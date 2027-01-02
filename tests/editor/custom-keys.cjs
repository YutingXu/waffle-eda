"use strict";
// A key the user added works and a key the user removed stays removed, in every key set, until the user changes it.
// Checked over all sets and commands, with files written by Waffle 0.8.7's own key map
// (tests/fixtures/compat/keymap-0.8.7.js.gz: keymap.js and keymap-presets.js of tag v0.8.7) and read back by it,
// and with presses as German and French keyboards send them. Run: node tests/editor/custom-keys.cjs
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm"), zlib = require("node:zlib");
const KEY = "atrium-keymap-v1", X = "Ctrl+Alt+Shift+F20", Y = "Ctrl+Alt+Shift+F19", app = path.join(__dirname, "../../app/shell/commands-keymap");
const NOW = [["../../kernel/trace/kernel-host.js", "../prefs-theme-i18n/theme.js", "command-rows.js", "keymap.js"], ["keymap-presets.js"], ["editor-keys.js"]].map(list => list.map(f => fs.readFileSync(path.join(app, f), "utf8")).join("\n"));
const OLD = [String(zlib.gunzipSync(fs.readFileSync(path.join(__dirname, "../fixtures/compat/keymap-0.8.7.js.gz"))))];
function load(sources, store = new Map()) {
  const g = {console, navigator: {platform: "Win32"}, writes: 0, localStorage: {getItem: k => store.get(k) ?? null, setItem: (k, v) => { g.writes++; store.set(k, String(v)); }}};
  g.globalThis = g; vm.createContext(g); for (const s of sources) vm.runInContext(s, g);
  let K = g.WaffleKeymap;
  // A binding is named by what it is; 0.8.7 and the edits below number them.
  if (sources !== OLD) {
    const whole = K;
    K = Object.create(whole, Object.fromEntries(["replaceBinding", "removeBinding", "setWhen"].map(f => [f, {value: (id, i, ...rest) => whole[f](id, whole.bindingsFor(id)[i] || {}, ...rest)}])));
  }
  return {g, K, store, read: text => { store.set(KEY, text); K.useStorage(g.localStorage); }, text: () => store.get(KEY)};
}
const now = load(NOW), old = load(OLD), N = now.K, O = old.K, same = (a, b, m) => assert.deepEqual(JSON.parse(JSON.stringify(a)), JSON.parse(JSON.stringify(b)), m);
const SETS = N.presets().map(p => p.id); assert.equal(SETS.length, 7);
const rows = (K, id) => K.bindingsFor(id).map(b => b.key + (b.when ? " [" + b.when + "]" : ""));
const full = id => (N.table().byCommand.get(id) || []).map(r => [r.key, r.when, r.anyShift, r.lead, r.label || ""].join(" | "));
const ids = O.commands().map(c => c.id).filter(id => N.command(id)), each = f => Object.fromEntries(ids.map(id => [id, f(id)]));
const sorted = o => Object.fromEntries(Object.entries(o).map(([id, list]) => [id, [...list].sort()]));
const own = {}; for (const s of SETS) { N.setPreset(s); own[s] = each(full); }
// The same edit of every command in `set`, on top of `text`, without a write for each. Leaves the file as stored.
function edits(h, set, f, text) {
  h.K.useStorage(null); if (text) h.K.importJSON(text); h.K.setPreset(set); for (const id of ids) f(id);
  h.read(JSON.stringify(JSON.parse(h.K.exportJSON())));
}

// The commands whose keys changed on purpose since 0.8.7, by set, in key or in context. All others have the keys they had there,
// and some gained one. A map from 0.8.7 has the new key at once where the user left the old one alone (`turned`).
const NUDGE = ["left", "right", "up", "down"].flatMap(d => ["nudge-" + d, "nudge-" + d + "-10"]), HELD = ["mirror-x", "mirror-y", "flip-side", "view-config"],
  DRAWN = ["delete", "route-back", "route-bend", "route-mode"]; // also the corners of a line drawn on a board
// Altium's tuning keys: amplitude and mitre exchanged theirs. KiCad's own keys: the commands that had them, and those that moved to one.
const TUNING = {"length-amplitude-down": ",", "length-amplitude-up": ".", "length-miter-down": "1", "length-miter-up": "2"}, DIRECTIONS = ["left", "right", "up", "down"];
const KICAD = {"paste-special": "Mod+Shift+V", "rotate-ccw": "R", "rotate-cw": "Shift+R", lock: "L", unlock: "L", "swap-variant-pick": "F", via: "Mod+Shift+V>Mod+Shift+X", "sch-power": "P", "sch-port": "H", "sch-offsheet": "Mod+L",
  "sch-sheet-symbol": "S", "sch-bus": "B", "sch-bus-entry": "Z", "sch-noerc": "Q", "sch-text": "T", "sch-line": "I", "sch-hierarchy-up": "Alt+Up Alt+Backspace", "pcb-pour-cutout": "Shift+C", "route-bend": "/",
  "length-amplitude-down": "4", "length-amplitude-up": "3", "length-gap-down": "2", "length-gap-up": "1", "length-properties": "Mod+L", "zoom-out": "F2>Mod+-", "zoom-in-pointer": "F1", "zoom-out-pointer": "F2",
  "layer-mode": "H", "layer-next": "+", "layer-prev": "-", ...Object.fromEntries(DIRECTIONS.flatMap(d => { const arrow = d[0].toUpperCase() + d.slice(1); return [["cursor-" + d + "-10", "Mod+" + arrow], ["camera-pan-" + d, "Shift+" + arrow]]; }))};
const ON_PURPOSE = {altium: ["deselect", "label", "move-corner-mode", "move-properties", "net-colours", ...Object.keys(TUNING), ...DRAWN, "pan-hold", ...HELD, ...NUDGE], classic: ["deselect", "label", "net-colours", ...DRAWN, "pan-hold", ...HELD, ...NUDGE],
  kicad: ["align-left", "annotate", "command-palette", "cross-probe", "distribute-h", "distribute-v", "drc", "duplicate", "fit-document", "flip-board", "insert-palette", "junction", "label", "lasso-select", "layer-controls",
    "library", "net-colours", "pan", "query-clear", "rotate", "rotate-cw", "route", "swap-library", "swap-variant-pick", "via", "zoom-in", "zoom-out", ...["power", "port", "offsheet", "sheet-symbol", "sheet-entry", "bus", "bus-entry", "noerc", "text",
    "textframe", "note", "line", "rect", "arc", "polygon", "image", "hierarchy-up"].map(x => "sch-" + x), ...["amplitude-down", "amplitude-up", "gap-down", "gap-up"].map(x => "length-" + x), ...DIRECTIONS.map(d => "cursor-" + d + "-10"), ...DRAWN, "pan-hold", ...HELD, ...NUDGE],
  allegro: ["command-bar", "label", "move-corner-mode", "move-properties", "rubber-stamp", ...Object.keys(TUNING), ...DRAWN, "pan-hold", ...HELD, ...NUDGE], modern: ["move-corner-mode", "move-properties", "rotate-ccw", "rotate-cw", "route", ...DRAWN, ...HELD]};
ON_PURPOSE.vscode = ON_PURPOSE.rts = ON_PURPOSE.altium;
const theirs = {}, ours = {}, like = r => r.replace("Ctrl+", "Mod+").split(" [")[0];
for (const s of SETS) {
  O.setPreset(s); N.setPreset(s); theirs[s] = each(id => rows(O, id)); ours[s] = each(id => rows(N, id));
  same(ids.filter(id => theirs[s][id].some(r => !ours[s][id].includes(r))).sort(), [...ON_PURPOSE[s]].sort(), "changed on purpose in " + s);
}
// A key that went from one command to another goes at once too, and so does one that stands in for a key the command lost
// (old>new where it had others). L in the 3D view was Layers in Modern and now flips the part.
const PASSED_ON = {altium: TUNING, vscode: TUNING, rts: TUNING, allegro: TUNING, kicad: KICAD, modern: {"flip-side": "L"}}, keyOf = r => r.split(" [")[0];
// The Shortcut reference has the keys of the cheat sheet command of that release, which is gone. Waffle Classic had none for it.
const SHEET = ["Mod+?", "Mod+Shift+/"];
const passed = (set, id, list) => id === "shortcuts" ? ours[set][id].filter(r => SHEET.includes(r)) : (PASSED_ON[set]?.[id]?.split(" ") || []).flatMap(word => {
  const [from, to = from] = word.split(">"), had = theirs[set][id];
  return had.length && !had.some(r => list.includes(r) && (from === to || keyOf(r) === from)) ? [] : ours[set][id].filter(r => keyOf(r) === to && !list.includes(r) && !had.some(o => like(o) === to));
});
// The contexts that have grown since. A key the user gave a command, with the context that the set's own key had there, has the new one.
const LINE = ["routing", "routing || corners"], ARROWS = ["canvas && selection", "(canvas || view3d) && selection"];
const GROWN = {"route-bend": LINE, "route-mode": LINE, "route-back": LINE, delete: ["!placing && selection", "!placing && selection || takesBack"], ...Object.fromEntries(NUDGE.map(id => [id, ARROWS])),
  ...Object.fromEntries(["mirror-x", "mirror-y"].map(id => [id, ["schematic && (selection || placing || dragging)", "schematic && (selection || placing || carrying)"]])),
  "net-colours": ["pcb", "pcb || schematic"], "move-corner-mode": ["(dragging || sticky) && !routing && !rotatable", "(dragging || carrying) && !routing && !rotatable"], "move-properties": ["canvas && (dragging || sticky) && !canProperties && !tuning", "canvas && busy && !canProperties && !tuning"]};
const grown = (set, id, r) => { const [was, is] = GROWN[id] || [], has = (list, when) => list.some(o => o.endsWith(" [" + when + "]")); return r === keyOf(r) + " [" + was + "]" && !ours[set][id].includes(r) && has(theirs[set][id], was) && has(ours[set][id], is) ? keyOf(r) + " [" + is + "]" : r; };
const turned = (set, id, list) => [...list.flatMap(r => theirs[set][id].includes(r) && !ours[set][id].includes(r) ? ours[set][id].find(n => like(n) === like(r)) ?? [] : grown(set, id, r)), ...list.length ? passed(set, id, list) : []];

// ---- 1. A key added or removed in one set holds in every set, also after an edit there; other keys keep their flags
for (const from of SETS) {
  const plus = id => X + " |  | false | false | ";
  // The removed key with its context, or in a set that has no such row, the key in any context. The arrows that Waffle
  // Classic and KiCad-like had with Ctrl in 0.8.7 still nudge with Ctrl after Mod and the arrow is removed in another set.
  const CTRL = ["classic", "kicad"], ctrl = (set, id) => CTRL.includes(set) && !CTRL.includes(from) && id.startsWith("nudge-");
  const left = (set, id) => {
    const [key, when] = own[from][id][0]?.split(" | ") || [], row = r => r.split(" | "), exact = r => row(r)[0] === key && row(r)[1] === when;
    if (ctrl(set, id)) return own[set][id].map(r => row(r)[0] === key ? r.replace("Mod+", "Ctrl+") : r); // KiCad-like has them in fewer contexts
    return own[set][id].filter(own[set][id].some(exact) ? r => !exact(r) : r => row(r)[0] !== key);
  };
  edits(now, from, id => { if (own[from][id].length) N.removeBinding(id, 0); N.addBinding(id, X); });
  const want = set => each(id => [...left(set, id), plus(id)]);
  const seen = what => { for (const set of SETS) { N.setPreset(set); same(each(full), want(set), what + " in " + from + ", seen in " + set); } };
  seen("changed"); now.read(now.text()); seen("changed, saved and reloaded");
  const text = N.exportJSON(); N.resetAll(); same(N.importJSON(text), []); seen("changed, exported and imported");
  // Another edit of the same commands in each other set, and its undoing, change nothing there or here.
  for (const set of SETS) edits(now, set, id => { N.addBinding(id, Y); N.removeBinding(id, N.bindingsFor(id).findIndex(b => b.key === Y)); }, now.text());
  seen("changed, then edited in every set");
}
// A key another set gives by itself is shown once there, and stays added here.
N.resetAll(); N.setPreset("altium"); N.addBinding("measure", "Mod+Shift+M"); N.setPreset("kicad");
same(rows(N, "measure"), ["Mod+Shift+M"]); N.addBinding("measure", X); N.setPreset("altium"); assert.ok(rows(N, "measure").includes("Mod+Shift+M"));
// A removed key stays removed when a later release gives it another context.
{
  const later = load(NOW), K = later.K; K.setPreset("kicad"); K.removeBinding("flip-side", K.bindingsFor("flip-side").findIndex(b => b.key === "L"));
  K.definePreset("kicad", {rows: [["L", "flip-side", "pcb && selection"], ["F", "flip-side", "pcb"]]});
  same(rows(K, "flip-side"), ["F [pcb]"]); later.read(later.text()); same(rows(K, "flip-side"), ["F [pcb]"]);
}
// Undoing a change leaves nothing behind; an edited key keeps its place.
N.resetAll(); N.addBinding("measure", X); N.removeBinding("measure", N.bindingsFor("measure").length - 1); same(JSON.parse(N.exportJSON()).bindings, {});
N.setPreset("kicad"); N.replaceBinding("swap-components", 0, X); same(rows(N, "swap-components"), [X, "Mod+Alt+S"]); now.read(now.text()); same(rows(N, "swap-components"), [X, "Mod+Alt+S"]);

// ---- 2. Files from 0.8.7: every key is read as it is there, and reading does not write
const typed = {}; for (const s of SETS) { O.setPreset(s); typed[s] = each(id => O.bindingsFor(id).map(b => ({key: b.key, when: b.when}))); }
const CHANGES = {
  "a key added": id => O.addBinding(id, X), "the first removed": id => O.removeBinding(id, 0), "the first replaced": id => O.replaceBinding(id, 0, X), "all cleared": id => O.setBindings(id, []),
  ...Object.fromEntries(SETS.flatMap(s => [[s + "'s keys typed", id => O.setBindings(id, typed[s][id])], [s + "'s keys and one more", id => O.setBindings(id, [...typed[s][id], {key: X, when: ""}])]]))};
for (const set of SETS) for (const [what, change] of Object.entries(CHANGES)) {
  edits(old, set, change);
  const text = old.text(), had = each(id => rows(O, id)), writes = now.g.writes;
  now.read(text); same(sorted(each(id => rows(N, id))), sorted(each(id => turned(set, id, had[id]))), what + " in 0.8.7's " + set);
  assert.equal(now.text(), text); assert.equal(now.g.writes, writes, "opening a file does not write it");
  if (!/typed|more/.test(what)) for (const other of SETS) { N.setPreset(other); if (/added|replaced/.test(what)) for (const id of ids) assert.ok(rows(N, id).includes(X) || !had[id].includes(X), id + " keeps the added key in " + other); }
}
// A change to the keys of the cheat sheet command there, or to those of the Shortcut reference, leaves the other's as they were, in every set.
for (const set of SETS) for (const id of ["shortcuts", "cheatsheet"]) for (const [what, lost] of [["a key added", []], ["the first removed", [SHEET[0]]], ["the first replaced", [SHEET[0]]], ["all cleared", SHEET]]) {
  O.resetAll(); O.setPreset(set); if (what !== "a key added" && !O.bindingsFor(id).length) continue;
  CHANGES[what](id); const text = old.text(), gone = id === "cheatsheet" || what === "all cleared" ? lost : [];
  for (const other of SETS) {
    now.read(text); N.setPreset(other); const list = rows(N, "shortcuts");
    same(SHEET.filter(k => list.includes(k)), SHEET.filter(k => other !== "classic" && !gone.includes(k)), id + ", " + what + " in 0.8.7's " + set + ", seen in " + other);
    if (/added|replaced/.test(what)) assert.ok(list.includes(X), id + " keeps the added key in " + other);
  }
}
// Each set as it says 0.8.7 had it (the marks of its rows) is the set that 0.8.7 has: where every command there was given
// one more key, that key is the only difference found for any of them.
for (const set of SETS) {
  edits(old, set, id => O.addBinding(id, X)); now.read(old.text()); N.setPreset(set === "kicad" ? "altium" : "kicad");
  const {changes} = JSON.parse(now.text());
  same(each(id => [changes[id].add.map(x => x.key), changes[id].remove]), each(() => [[X], []]), set + " as 0.8.7 had it");
}
// A key given to a set since then is not one that the user of such a file removed: in every set the command keeps the
// presses it had there, except those of a key the file leaves out or that the set has given to another command.
const presses = (K, id) => (K.table().byCommand.get(id) || []).flatMap(r => r.seqs.map(q => [r.key, q.join()]));
const had = {}; for (const s of SETS) { O.resetAll(); O.setPreset(s); had[s] = each(id => presses(O, id)); }
for (const set of SETS) {
  edits(old, set, id => O.addBinding(id, X)); now.read(old.text());
  for (const other of SETS) { N.setPreset(other); for (const id of ids) if (id !== "flip-side") /* KiCad-like F: its context changed, not its key */ { const runs = new Set(presses(N, id).map(p => p[1]));
    for (const [key, press] of had[other][id]) if (ours[other][id].some(r => like(r) === like(key))) assert.ok(runs.has(press), id + " keeps " + key + " in " + other + " after a key is added in 0.8.7's " + set); } }
}
// Ctrl+Left, removed in Waffle Classic before it became Mod+Left there, stays removed, and only there.
now.read(JSON.stringify({format: "atrium-keys", version: 1, preset: "classic", bindings: {"nudge-left": [{key: X}]},
  changes: {"nudge-left": {list: [{key: X}], add: [{key: X}], remove: [{key: "Ctrl+Left", when: "canvas && selection"}]}}}));
same(rows(N, "nudge-left"), [X]); N.setPreset("altium"); assert.ok(rows(N, "nudge-left").includes("Mod+Left [(canvas || view3d) && selection]"));
// Mod+arrow, replaced in a set that had it in 0.8.7 or in a build before these keys, leaves the Ctrl+arrow of the other two sets. There it can be removed too.
for (const set of SETS.filter(s => /^(altium|vscode|allegro|rts)$/.test(s))) for (const id of ["nudge-left", "nudge-up-10"]) {
  const key = id === "nudge-left" ? "Left" : "Shift+Up", context = set => ours[set][id][0].slice(keyOf(ours[set][id][0]).length);
  const row = {key: "Mod+" + key, when: "canvas && selection"}, x = {key: X, when: row.when}, own = X + " [" + ARROWS[1] + "]";
  O.resetAll(); O.setPreset(set); O.replaceBinding(id, 0, X);
  for (const text of [old.text(), JSON.stringify({format: "atrium-keys", version: 1, preset: set, bindings: {[id]: [x]}, changes: {[id]: {list: [x], add: [{...x, at: 0}], remove: [row]}}})])
    for (const other of ["classic", "kicad"]) {
      const here = context(other); now.read(text); same(rows(N, id), [own]); N.setPreset(other); same(rows(N, id).sort(), [own, "Ctrl+" + key + here].sort(), id + " in " + other + ", replaced in " + set);
      N.removeBinding(id, rows(N, id).indexOf("Ctrl+" + key + here)); now.read(now.text()); same(rows(N, id), [own]); N.setPreset(set); same(rows(N, id), [own]);
    }
}
// A key moved in 0.8.7, or in a build from before these contexts, to one of its own works in the board drawing tools as the set's own
// key does, in every set, also after an edit and a restart, and 0.8.7 still reads it. A context that the user wrote stays: there any
// other than the set's own, and here that one too.
{
  const drawing = facts => ({kind: "pcb", tool: "pcb-draw", canvas: true, interactive: true, canProperties: true, ...facts}), LAST = "Ctrl+Alt+F18";
  for (const set of SETS) for (const [id, fact] of [["route-bend", "corners"], ["route-mode", "corners"], ["route-back", "corners"], ["delete", "takesBack"]]) {
    const [was, is] = GROWN[id], runs = K => K.resolve(X, id === "delete" ? {kind: "pcb", tool: "select", canvas: true, selected: true, selectionCount: 1} : {kind: "pcb", tool: "route", canvas: true, interactive: true});
    O.resetAll(); O.setPreset(set); O.setBindings(id, [{key: X, when: was}]);
    const before = theirs[set][id].map(r => ({key: keyOf(r), when: r.slice(keyOf(r).length + 2, -1)})), x = {key: X, when: was};
    const later = JSON.stringify({format: "atrium-keys", version: 1, preset: set, bindings: {[id]: [x]}, changes: {[id]: {list: [x], add: [x], remove: before}}});
    for (const [from, text] of [["0.8.7", old.text()], ["a build before these contexts", later]]) {
      const m = [id, set, from].join(", "); now.read(text); assert.equal(N.resolve(X, drawing({[fact]: true})), id, m); assert.equal(N.resolve(X, drawing()), null, m); assert.equal(runs(N), id, m);
      for (const other of SETS) { N.setPreset(other); assert.equal(N.resolve(X, drawing({[fact]: true})), id, m + ", in " + other); }
      N.setPreset(set); N.addBinding(id, LAST); now.read(now.text()); assert.ok(rows(N, id).includes(X + " [" + is + "]"), m + ", edited"); old.read(now.text()); assert.equal(runs(O), id, m + ", back in 0.8.7");
      N.setWhen(id, rows(N, id).indexOf(X + " [" + is + "]"), was); now.read(now.text()); assert.ok(rows(N, id).includes(X + " [" + was + "]"), m + ", with a context of the user's own");
    }
    O.resetAll(); O.setPreset(set); O.setBindings(id, [{key: X, when: "pcb && " + was}]); now.read(old.text()); assert.ok(rows(N, id).includes(X + " [pcb && " + was + "]"));
  }
}
// Mod+arrow becomes Ctrl+arrow, and the other way round, in Waffle Classic and KiCad-like as in any set.
for (const mac of [true, false]) for (const set of ["classic", "kicad"]) {
  N.setPlatform(mac); N.resetAll(); N.setPreset(set); const when = ours[set]["nudge-left"][0].replace("Mod+Left", ""), shown = () => N.hintKey("nudge-left", "pcb");
  for (const key of ["Ctrl+Left", "Mod+Left", "Ctrl+Left"]) {
    N.replaceBinding("nudge-left", 0, key); for (let i = 0; i < 2; i++) { same(rows(N, "nudge-left"), [key + when], set + ", replaced by " + key); assert.equal(shown(), key); now.read(now.text()); }
  }
  N.removeBinding("nudge-left", 0); same(rows(N, "nudge-left"), []); now.read(now.text()); same(rows(N, "nudge-left"), []);
}
N.setPlatform(false);
// A command left without a key by a map from a build before these keys stays so, also after another set and a reload, and when it is
// given one it gets only that. A key that is left here when the others are removed stays.
for (const [set, id, ...keys] of [["classic", "find-replace", "Mod+H"], ["kicad", "find-replace", "Mod+H"], ["altium", "selmem-add-1", "Mod+Shift+1"], ["vscode", "selmem-add-8", "Mod+Shift+8"], ["classic", "zoom-in", "+"], ["kicad", "zoom-in", "+"]]) {
  const text = JSON.stringify({format: "atrium-keys", version: 1, preset: set, bindings: {[id]: []}, changes: {[id]: {list: [], add: [], remove: keys.map(key => ({key, when: ""}))}}});
  now.read(text); same(rows(N, id), [], id + ", cleared in " + set); assert.equal(now.text(), text);
  N.setPreset("modern"); now.read(now.text()); N.setPreset(set); now.read(now.text()); same(rows(N, id), [], id + ", cleared in " + set + ", after another set");
  N.addBinding(id, X); now.read(now.text()); same(rows(N, id), [X], id + ", cleared in " + set + ", then given a key");
  N.resetAll(); N.setPreset(set); const kept = rows(N, id).filter(r => !keys.includes(keyOf(r))); assert.ok(kept.length);
  for (const key of keys) N.removeBinding(id, rows(N, id).findIndex(r => keyOf(r) === key)); same(rows(N, id), kept); now.read(now.text()); same(rows(N, id), kept, id + " keeps its other key in " + set);
}
// The first edit here of a command whose keys such a map changed gives it what the edit says and nothing else: no key that
// the set gained since, also not when its last key goes. A row kept from 0.8.7 may show as
// what it became: Ctrl and an arrow as Mod and the arrow, and L for Layers in Modern without the 3D selection.
{
  const text = r => r.key + (r.when ? " [" + r.when + "]" : ""), saved = (set, id, was, list) => JSON.stringify({format: "atrium-keys", version: 1, preset: set, bindings: {[id]: list}, changes: {[id]: {list,
    add: list.filter(x => !was.some(y => text(x) === text(y))), remove: was.filter(x => !list.some(y => text(x) === text(y)))}}});
  const change = {"replaced": was => [{key: X}, ...was.slice(1)], "added": was => [...was, {key: X}], "all replaced": () => [{key: X}]};
  const act = {"add": id => N.addBinding(id, Y), "replace": id => N.replaceBinding(id, 0, Y), "remove": id => N.removeBinding(id, 0), "remove all": id => { while (rows(N, id).length) N.removeBinding(id, 0); }};
  const result = {"add": r => [...r, Y], "replace": r => [Y + (r[0].match(/ \[.*/) || [""])[0], ...r.slice(1)], "remove": r => r.slice(1), "remove all": () => []}, kept = r => r.replace(/^Ctrl(?=.*\+(Left|Right|Up|Down)\b)/, "Mod").replace(/^(L \[pcb && !placing) && !\(view3d.*/, "$1]");
  let gained = 0;
  for (const set of SETS) for (const id of ids) {
    O.resetAll(); O.setPreset(set); N.resetAll(); N.setPreset(set); const was = O.bindingsFor(id).map(b => ({key: b.key, ...(b.when && {when: b.when})}));
    if (rows(N, id).every(r => rows(O, id).includes(r))) continue;
    gained++;
    for (const [what, f] of Object.entries(change)) {
      O.setBindings(id, f(was)); const maps = {"0.8.7": old.text(), "a build before these keys": saved(set, id, was, f(was))};
      for (const [from, map] of Object.entries(maps)) for (const op of Object.keys(act)) {
        now.read(map); const want = result[op](rows(N, id)).map(kept), m = [id, set, what, from, op].join(", "); act[op](id);
        same(rows(N, id).map(kept), want, m); now.read(now.text()); same(rows(N, id).map(kept), want, m + ", reloaded");
      }
    }
  }
  assert.ok(gained > 40);
}
// A command cleared in one set and then given a key in another, where a new key shows, gets only that key where it was
// cleared, and the new key stays in the other set. So it does when an old key is replaced or removed there.
for (const [edit, there] of [[() => N.addBinding("zoom-in", Y), ["Mod+=", "Mod++", Y]], [() => N.replaceBinding("zoom-in", 0, Y), [Y, "Mod++"]], [() => N.removeBinding("zoom-in", 0), ["Mod++"]]]) {
  now.read(JSON.stringify({format: "atrium-keys", version: 1, preset: "classic", bindings: {"zoom-in": []}, changes: {"zoom-in": {list: [], add: [], remove: [{key: "+", when: ""}]}}}));
  N.setPreset("altium"); same(rows(N, "zoom-in"), ["Mod+=", "Mod++"]); edit();
  for (let i = 0; i < 2; i++) { N.setPreset("classic"); same(rows(N, "zoom-in"), there.includes(Y) ? [Y] : []); N.setPreset("altium"); same(rows(N, "zoom-in"), there); now.read(now.text()); }
}
// Given a key where it was cleared, the command keeps its keys in the other set.
now.read(JSON.stringify({format: "atrium-keys", version: 1, preset: "classic", bindings: {"zoom-in": []}, changes: {"zoom-in": {list: [], add: [], remove: [{key: "+", when: ""}]}}}));
N.addBinding("zoom-in", Y); same(rows(N, "zoom-in"), [Y]); N.setPreset("altium"); same(rows(N, "zoom-in"), ["Mod+=", "Mod++", Y]);

// That edit changes nothing else in the other six sets, not even a key gained since; and going to another set, restarting and
// coming back changes nothing at all.
{
  const see = text => Object.fromEntries(SETS.map(s => { now.read(text); N.setPreset(s); return [s, each(id => rows(N, id))]; }));
  const act = {"add": id => N.addBinding(id, Y), "replace": id => N.replaceBinding(id, rows(N, id).indexOf(X), Y), "remove": id => N.removeBinding(id, rows(N, id).indexOf(X))};
  const result = {"add": r => [...r, Y], "replace": r => r.map(k => k === X ? Y : k), "remove": r => r.filter(k => k !== X)};
  for (const set of SETS) {
    edits(old, set, id => O.addBinding(id, X)); const text = old.text(), before = see(text), other = set === "kicad" ? "altium" : "kicad";
    now.read(text); N.setPreset(other); now.read(now.text()); N.setPreset(set); same(each(id => rows(N, id)), before[set], set + ", after another set and a restart");
    for (const op of Object.keys(act)) {
      edits(now, set, act[op], text); const after = see(now.text());
      for (const s of SETS) same(each(id => [...after[s][id]].sort()), each(id => result[op](before[s][id]).sort()), op + " in " + set + ", seen in " + s);
    }
  }
}
// A key that a set gained does not take a press the user gave to another command: not after another set and a restart, not
// from a map that a build before these keys saved after such a switch, and not after an edit here.
for (const [set, id, key] of [["kicad", "drag-object", "G"], ["altium", "selmem-add-1", "Shift+1"], ["classic", "drag-object", "M D"]]) {
  O.resetAll(); O.setPreset(set); O.addBinding(id, X); O.addBinding("measure", key); const text = old.text(), {bindings} = JSON.parse(text);
  const change = (id, added) => ({list: bindings[id], add: [{key: added, when: ""}], remove: [], set});
  const switched = JSON.stringify({format: "atrium-keys", version: 1, preset: set, bindings, changes: {[id]: change(id, X), measure: change("measure", key)}});
  for (const map of [text, switched]) {
    now.read(map); const shown = rows(N, id), check = (keys, what) => { same(rows(N, id), keys, id + what); assert.equal(N.resolve(key, {kind: "pcb", tool: "select", canvas: true}), "measure", key + what); };
    check(shown, " as opened"); assert.ok(!shown.includes(key));
    N.setPreset("modern"); now.read(now.text()); N.setPreset(set); check(shown, " after another set"); now.read(now.text()); check(shown, " after another restart");
    N.addBinding(id, Y); now.read(now.text()); check([...shown, Y], " after an edit");
  }
}
// A gained key that is left when the older one is removed here is still there after a build before these keys has saved
// the map. Such a build keeps these fields and no others.
for (const [set, id, key] of [["classic", "find-replace", "Mod+H"], ["altium", "selmem-add-3", "Mod+Shift+3"], ["classic", "zoom-in", "+"]]) {
  N.resetAll(); N.setPreset(set); N.removeBinding(id, rows(N, id).indexOf(key)); const left = rows(N, id), d = JSON.parse(now.text()), c = d.changes[id];
  assert.equal(left.length, 1); const keep = list => list.map(({key, when, press, at}) => ({key, when, press, at}));
  d.bindings[id] = []; d.changes[id] = {list: [], add: keep(c.add), remove: keep(c.remove), clear: c.clear, set: c.set};
  now.read(JSON.stringify(d)); same(rows(N, id), left, id + " through an older build");
}

// ---- 3. Back into 0.8.7: the same keys do the same things; what it then changes is what counts here
const STATES = ["pcb", "schematic"].flatMap(kind => [{}, {tool: "move-object", interactive: true}, {tool: "place", interactive: true}, {dragging: true}, {tool: "route", interactive: true}]
  .flatMap(s => [false, true].map(selected => ({kind, tool: "select", canvas: true, rotatable: selected, selected, selectionCount: +selected, ...s}))));
const CARRY = s => ({...s, carrying: !!s.dragging || ["place", "paste", "move-object"].includes(s.tool)});
const words = list => list.map(r => r.replace(/\bcarrying\b/g, "(moving || tool == place || tool == paste || dragging)"));
// A set's key that changed on purpose is written as 0.8.7 has it, and one that the set gave away is written there again. Only
// where the command keeps no key it had there, and lost one here, are its keys written as they are, since an empty list clears it.
const back = (set, id, r) => ours[set][id].includes(r) && !theirs[set][id].includes(r) ? theirs[set][id].find(n => like(n) === like(r) && !ours[set][id].includes(n)) || r : r;
const written = (set, id) => {
  const here = rows(N, id), had = theirs[set][id], moved = passed(set, id, had), lost = had.filter(r => !ours[set][id].some(n => n === r || like(n) === like(r)));
  if (!here.some(r => had.includes(back(set, id, r))) && (moved.some(r => !here.includes(r)) || had.length && !lost.length)) return here;
  return [...here.filter(r => !moved.includes(r)).map(r => back(set, id, r)), ...lost];
};
const alike = (a, b, m) => same(each(id => words(a(id)).sort()), each(id => words(b(id)).sort()), m);
for (const set of SETS) {
  edits(now, "altium", id => N.addBinding(id, Y)); edits(now, set, id => { if (N.bindingsFor(id).length > 2) N.removeBinding(id, 1); }, now.text());
  old.read(now.text()); assert.equal(O.preset(), set); alike(id => rows(O, id), id => written(set, id), set + " as 0.8.7 reads it");
  for (const id of ids) for (const b of N.bindingsFor(id)) if (!passed(set, id, theirs[set][id]).some(r => keyOf(r) === b.key) && /carrying/.test(back(set, id, b.key + " [" + b.when + "]"))) for (const s of STATES)
    assert.equal(O.resolve(b.key, s) === id, N.resolve(b.key, CARRY(s)) === id, set + " " + id + " on " + b.key + " in 0.8.7, " + JSON.stringify(s));
  // 0.8.7 changes one command and writes the file again: its lists count, for that command and the others.
  O.addBinding("save", "F9"); now.read(old.text()); same(each(id => words(rows(N, id)).sort()), each(id => [...new Set(words(turned(set, id, rows(O, id))))].sort()), set + " after a change in 0.8.7");
}
// One edit here of any key of any command is still there after 0.8.7 has changed another command. A key that the set gained
// or moved to a command cannot be kept away by a list that 0.8.7 also reads, where the command keeps a key it had there or
// had none: the list of these commands is the same whether that key was removed or never seen.
{
  const RETURNS = {altium: [], vscode: [], allegro: [], rts: [], kicad: ["paste-special", "rotate-ccw", "rotate-cw", "lock", "unlock", "swap-variant-pick", "pcb-pour-cutout", "route-bend", "length-properties", "zoom-in-pointer", "zoom-out-pointer", "layer-mode", "layer-next", "layer-prev",
    ...DIRECTIONS.map(d => "camera-pan-" + d)], modern: ["flip-side"]}, returned = {};
  for (const list of Object.values(RETURNS)) list.push("shortcuts"); // the cheat sheet's keys
  let trips = 0;
  for (const set of SETS) for (const id of ids) if (id !== "save") {
    const acts = [["a key added", () => N.addBinding(id, X)], ...ours[set][id].flatMap((r, i) => [[r + " removed", () => N.removeBinding(id, i), r], [r + " replaced", () => N.replaceBinding(id, i, X), r]])];
    for (const [what, act, gone] of acts) {
      now.read(JSON.stringify({format: "atrium-keys", version: 1, preset: set, bindings: {}})); act(); const here = rows(N, id).map(r => grown(set, id, r)).sort(); // (Allegro's F7, moved to X)
      old.read(now.text()); O.addBinding("save", "F9"); now.read(old.text()); const back = rows(N, id).sort(); trips++;
      if (JSON.stringify(back) === JSON.stringify(here)) continue;
      same(back, [...here, gone].sort(), [set, id, what, "through 0.8.7"].join(", ")); (returned[set] ??= new Set()).add(id);
    }
  }
  same(Object.fromEntries(Object.entries(returned).map(([set, list]) => [set, [...list].sort()])), Object.fromEntries(Object.entries(RETURNS).map(([set, list]) => [set, [...list].sort()])), "commands whose removed key comes back");
  assert.ok(trips > 3000, trips + " trips");
}
// `changes` counts only for a list nobody edited since, also when the sets' own keys have changed in between.
N.resetAll(); N.setPreset("altium"); N.addBinding("save", "F9"); N.addBinding("undo", "F8");
{
  const d = JSON.parse(now.text()); d.bindings.save = ["F7"]; d.bindings.undo = d.changes.undo.list = [{key: "Alt+Backspace"}, {key: "F8"}];
  now.read(JSON.stringify(d)); same(rows(N, "save"), ["F7"]); same(rows(N, "undo"), ["Mod+Z", "F8"]);
  N.setPreset("kicad"); same(rows(N, "save"), ["F7"], "also in another set");
}

// A key that several changed commands share still runs the same one, also after a switch to another set and back. Presses
// of a command whose own keys or contexts changed on purpose are left out, and the sequences KiCad-like gave up on sheets.
for (const set of SETS) for (const all of [false, true]) {
  const changed = new Set([...ON_PURPOSE[set], ...Object.keys(PASSED_ON[set] ?? {}), ...set === "kicad" ? ["prefix"] : []]);
  edits(old, set, id => O.addBinding(id, X)); O.setBindings("measure", [...O.bindingsFor("measure"), ...ids.flatMap((id, i) => i % 9 ? [] : O.bindingsFor(id).slice(0, 1))]);
  // (`all`: each command also got a key that the set has for another one.)
  if (all) { const taken = [...new Set(ids.flatMap(id => O.bindingsFor(id).map(b => b.key)))].filter(k => k !== O.normalize(X)); taken.forEach((key, i) => O.addBinding(ids[i * 7 % ids.length], key)); }
  const keys = [...new Set(ids.flatMap(id => O.bindingsFor(id).map(b => b.key)))], runs = (K, state) => STATES.map(s => keys.map(k => K.resolve(k, state(s))));
  const before = runs(O, s => s), smaller = (k, now, was) => { if (N.normalize(k) !== N.normalize(X)) return false; const wide = id => Math.max(...N.table().byCommand.get(id)?.filter(r => r.source === "user" && N.normalize(r.key) === N.normalize(k)).map(r => { const on = N.contexts().filter(s => r.test(s, s.canvas)); return on.some(s => s.kind === "schematic") && on.some(s => s.kind === "pcb") ? 2 : on.length && on.every(s => s.view3d) ? 0 : 1; }) ?? [], -1); return wide(now) >= 0 && wide(now) < wide(was); }, // (X is the one key that the user gave here; of two such keys the smaller place wins now)
    unlike = (a, b) => a.map((list, s) => list.flatMap((id, k) => id === b[s][k] || all && set === "vscode" && keys[k] === "P W" && id === "route" /* its two keys changed places there since */ || smaller(keys[k], b[s][k], id) || [id, b[s][k]].some(x => changed.has(x)) ? [] : [keys[k], id, b[s][k]]));
  const none = STATES.map(() => []); now.read(old.text()); same(unlike(before, runs(N, CARRY)), none, "keys shared in 0.8.7's " + set);
  N.setPreset(set === "kicad" ? "rts" : "kicad"); now.read(now.text()); N.setPreset(set); now.read(now.text()); same(unlike(before, runs(N, CARRY)), none, "keys shared in 0.8.7's " + set + ", after another set");
}
// Two keys that the user gives here are settled by their places also where the map comes from 0.8.7 and a command changed there
// has the same key from its set; the key map, its list of conflicts and the check of one key agree on it.
for (const set of SETS) for (const id of ids.filter((id, i) => i % 9 === 0 && !["save", "undo", "redo"].includes(id))) {
  O.resetAll(); O.setPreset(set); const key = O.bindingsFor(id).map(b => b.key).find(k => !/ /.test(k)); if (!key) continue;
  O.addBinding(id, X); now.read(old.text()); if (!N.bindingsFor(id).some(b => b.key === N.normalize(key))) continue;
  N.addBinding("undo", key); N.addBinding("save", key, "pcb"); const at = kind => N.resolve(key, N.stateOf({kind, tool: "select", canvas: true, count: 1}));
  if (at("schematic") !== "prefix") assert.equal(at("schematic"), "undo", [set, id, key].join()); if (at("pcb") !== "prefix") assert.equal(at("pcb"), "save", [set, id, key].join());
  const pair = c => [c.a.command, c.b.command].sort().join() === "save,undo"; assert.ok(!N.conflicts().some(pair), [set, id, key].join()); assert.ok(!N.checkKey(key, "pcb", "save").clashes.some(c => c.command === "undo")); assert.equal(N.checkKey(key, "", "undo").clashes.length, N.conflicts().filter(c => [c.a.command, c.b.command].includes("undo")).length, [set, id, key].join());
  // The check says the same before a command has the key, and every command that its notes name runs somewhere.
  N.removeBinding("save", N.bindingsFor("save").findIndex(b => b.key === N.normalize(key) && b.when === "pcb"));
  for (const when of ["pcb", "schematic"]) {
    const early = N.checkKey(key, when, "save"); N.addBinding("save", key, when); const late = N.checkKey(key, when, "save"); assert.deepEqual([early.problems, early.notes], [late.problems, late.notes], [set, id, key, when].join());
    const run = new Set(N.contexts().map(s => N.resolve(key, s))); for (const n of late.notes) assert.ok([...run].some(c => N.command(c) && n.includes(" runs " + N.command(c).title.replace(/…$/, ""))), [set, id, key, n].join());
    N.removeBinding("save", N.bindingsFor("save").findIndex(b => b.key === N.normalize(key) && b.when === when));
  }
  // Another key for a command, and its removal, change nothing about the key that it shares since 0.8.7.
  O.addBinding("redo", key); now.read(old.text()); const shared = () => N.contexts().map(s => N.resolve(key, s)), was = shared();
  // (0.8.8 to 0.8.10 wrote such an edit without the mark `given`.)
  N.addBinding("redo", "Ctrl+Alt+Shift+F19"); assert.deepEqual(shared(), was, [set, id, key].join());
  const edited = now.text(); now.read(JSON.stringify(JSON.parse(edited, (k, v) => k === "given" ? undefined : v))); assert.deepEqual(shared(), was, "without the mark: " + [set, id, key].join()); now.read(edited);
  N.removeBinding("redo", N.bindingsFor("redo").findIndex(b => /F19/.test(b.key))); now.read(now.text()); assert.deepEqual(shared(), was, [set, id, key].join());
}
N.resetAll(); N.setPreset("altium");
// A command cleared in 0.8.7 has no key in any set, whichever was chosen at the update, until it is given one.
O.resetAll(); O.setPreset("altium"); O.setBindings("find", []); O.setPreset("classic"); now.read(old.text());
for (const set of SETS) { N.setPreset(set); now.read(now.text()); same(rows(N, "find"), [], "find in " + set); }
N.addBinding("find", X); for (const set of SETS) { N.setPreset(set); now.read(now.text()); same(rows(N, "find"), [X], "find in " + set); }

// ---- Two commands that exchanged their keys: amplitude and mitre while tuning in the sets from Altium, amplitude and gap in
// KiCad-like. A key the user left alone is the set's new key at once; a key the user set stays theirs; and 0.8.7 still reads
// its own. Also in a set made for this check, with the marks written in its rows and with those that the key map finds.
{
  const DOWN = "length-amplitude-down", NEW = {was: ""}, tuning = {kind: "pcb", tool: "length-tune", interactive: true, tuning: true, canvas: true};
  const swap = (a, b) => ({base: "classic", rows: [[",", DOWN, "tuning", a], ["1", "length-miter-down", "tuning", b]]});
  for (const [how, set, to, MITER, made] of [["made, with the marks written", "vscode", ",", "length-miter-down", swap({was: "1"}, {was: ","})], ["made, with the marks found", "vscode", ",", "length-miter-down", swap(NEW, NEW)],
    ...["altium", "vscode", "rts", "allegro"].map(set => [set, set, ",", "length-miter-down"]), ["kicad", "kicad", "4", "length-gap-up"]]) {
    const later = load(NOW), K = later.K, runs = (K, ...keys) => keys.map(k => K.resolve(k, tuning)); if (made) K.definePreset(set, made);
    const back = () => later.read(later.text()), check = (want, m) => same(runs(K, "1", to, X), want, how + ", " + m);
    K.setPreset(set); check([MITER, DOWN, null], "nothing changed"); same(rows(K, DOWN), [to + " [tuning]"]);
    for (const [what, change, want, before] of [
      ["a key added to one", () => O.addBinding(DOWN, X), [MITER, DOWN, DOWN], [DOWN, MITER, DOWN]],
      ["a key added to the other", () => O.addBinding(MITER, X), [MITER, DOWN, MITER], [DOWN, MITER, MITER]],
      ["the key of one removed", () => O.setBindings(DOWN, []), [MITER, null, null], [null, MITER, null]],
      ["the key of one replaced", () => O.replaceBinding(DOWN, 0, X), [MITER, null, DOWN], [null, MITER, DOWN]],
      ["the new key given to it by the user", () => O.addBinding(DOWN, to, "tuning"), [MITER, DOWN, null], [DOWN, DOWN, null]],
      ["the old key given to a third", () => O.addBinding("measure", "1"), ["measure", DOWN, null], ["measure", MITER, null]],
      ["the two exchanged by the user", () => { O.setBindings(DOWN, [{key: to, when: "tuning"}]); O.setBindings(MITER, [{key: "1", when: "tuning"}]); }, [MITER, DOWN, null], [MITER, DOWN, null]]]) {
      O.resetAll(); O.setPreset(set); change(); same(runs(O, "1", to, X), before); const text = old.text();
      later.read(text); check(want, what); assert.equal(later.text(), text); same(K.conflicts().filter(c => c.a.source !== "user" && c.b.source !== "user"), []);
      const id = /other|third/.test(what) ? MITER : DOWN; K.addBinding(id, Y); check(want, what + ", then edited"); back(); check(want, what + ", then edited and reloaded");
      old.read(later.text()); same(runs(O, "1", to, X), before, how + ", " + what + ", back in 0.8.7");
      O.addBinding("save", "F9"); later.read(old.text()); check(want, what + ", after a change in 0.8.7");
      K.setPreset("classic"); back(); K.setPreset(set); back(); check(want, what + ", after another set");
    }
    // Changed here: in a set without the exchange nothing else moves.
    K.resetAll(); K.setPreset(set); K.removeBinding(DOWN, 0); back(); check([MITER, null, null], "removed here"); K.setPreset("classic"); check([DOWN, MITER, null], "removed there");
    K.resetAll(); K.setPreset("classic"); K.removeBinding(DOWN, 0); back(); check([null, MITER, null], "removed where it is 1"); K.setPreset(set); check([MITER, DOWN, null], "seen where it is " + to);
  }
}

// ---- 4. Commands and sets that load later
{
  const lazy = load(NOW.slice(0, 1)), K = lazy.K, file = {format: "atrium-keys", version: 1, preset: "modern", bindings: {"command-palette": [{key: "Mod+K"}, {key: "F9"}], "x.go": [{key: "F7"}, {key: "F6"}]}};
  lazy.read(JSON.stringify(file)); same(rows(K, "command-palette"), ["Mod+K", "F9"]);
  vm.runInContext(NOW[1], lazy.g);
  K.registerCommand({id: "x.go", title: "Go", defaultKeys: ["F7", "F5"]}); same(rows(K, "x.go"), ["F7", "F6"]);
  assert.equal(lazy.text(), JSON.stringify(file), "loading a set or an extension does not write the file");
  K.unregisterCommand("x.go"); K.setPreset("altium"); lazy.read(lazy.text()); K.registerCommand({id: "x.go", title: "Go", defaultKeys: ["F7", "F5"]}); same(rows(K, "x.go"), ["F7", "F6"], "made while the extension was away");
}
// The shortcut of a macro is the user's own key: it runs the macro in every set, and a clash with the set's key is listed. The
// key of an installed extension runs as in 0.8.7, or its clash is listed. A key that a set only keeps free stays theirs.
{
  const KEYS = ["Ctrl+E", "F8", "F5", "Ctrl+Q", "Ctrl+Alt+G", "Ctrl+Shift+K", "Ctrl+Shift+G", "Ctrl+F8", "Alt+Z", "Ctrl+Shift+V"], at = ["pcb", "schematic"].map(kind => ({kind, tool: "select", canvas: true}));
  for (const [whose, id] of [["user", "macros.alias.go"], ["extension", "you.go"]]) for (const set of SETS) for (const key of KEYS) {
    const without = [N, O].map(K => { K.resetAll(); K.setPreset(set); return at.map(s => K.resolve(key, s)); });
    for (const K of [N, O]) K.registerCommand({id, title: "Go", defaultKeys: key, keysFrom: whose});
    const where = [whose, key, set].join(", "), clashes = N.conflicts().filter(c => [c.a.command, c.b.command].includes(id)).map(c => [c.a.command, c.b.command].find(x => x !== id));
    same(rows(N, id), rows(O, id), where + " is shown");
    at.forEach((s, i) => {
      if (whose === "user") assert.equal(N.resolve(key, s), id, where); else assert.equal(N.resolve(key, s), without[0][i] ?? id, where);
      if (without[0][i]) assert.ok(clashes.includes(without[0][i]) || without[0][i] === "prefix", where + " clashes with " + without[0][i]);
    });
    if (whose === "user") { // a key given in Keyboard Shortcuts comes before a macro's
      N.addBinding("measure", key); assert.equal(N.resolve(key, at[0]), "measure", where); N.resetAll(); N.setPreset(set);
      N.addBinding(id, X); same(rows(N, id), [...rows(O, id), X]); assert.equal(N.resolve(key, at[0]), id, where + ", with another key"); N.resetAll();
    }
    for (const K of [N, O]) K.unregisterCommand(id);
  }
}
// ---- 5. Modern's ⌘K still opens Quick Search at once and Shift+Delete still deletes after a key is added
N.resetAll(); N.setPreset("modern"); N.addBinding("command-palette", X); assert.ok(N.table().byCommand.get("command-palette").some(r => r.key === "Mod+K" && r.lead));
N.setPreset("altium"); N.addBinding("delete", X); assert.equal(N.resolve("Shift+Delete", {kind: "pcb", tool: "select", canvas: true, selected: true}), "delete");

// ---- 6. Layouts. [what, key typed, physical key, modifiers]
const PRESS = [["German /", "/", "Digit7", "shift"], ["German ;", ";", "Comma", "shift"], ["German =", "=", "Digit0", "shift"], ["French 3", "3", "Digit3", "shift"], ["French .", ".", "Comma", "shift"],
  ["German Ctrl+Alt+Z", "z", "KeyY", "ctrl", "alt"], ["French Alt+A", "a", "KeyQ", "alt"], ["German Ctrl+Shift+7", "/", "Digit7", "ctrl", "shift"], ["French Ctrl+Shift+:", "/", "Period", "ctrl", "shift"], ["US Shift+/", "?", "Slash", "shift"], ["US Shift+1", "!", "Digit1", "shift"], ["US Ctrl+Shift+1", "!", "Digit1", "ctrl", "shift"], ["Russian Ctrl+S", "ы", "KeyS", "ctrl"]];
const event = ([, key, code, ...mods]) => ({key, code, shiftKey: mods.includes("shift"), ctrlKey: mods.includes("ctrl"), altKey: mods.includes("alt"), metaKey: false, target: null, preventDefault() {}});
const idle = {kind: "pcb", tool: "select", canvas: true, selected: true, selectionCount: 1, documentId: "d"};
const press = (p, state = idle) => { const ran = []; now.g.WaffleEditorKeys.create(a => ran.push(a), () => {}).handle(event(p), state); return ran.join(); };
const pressOld = p => { const e = event(p), n = O.table().root.get(O.eventKey(e) * 16 + O.eventMask(e, O.eventKey(e))); return n ? O.firstPass(n.bindings, idle, true)?.command.action : ""; };
for (const p of PRESS) {
  O.resetAll(); O.setPreset("altium"); 
  O.addBinding("measure", O.chordFromEvent(event(p))); now.read(old.text());
  assert.equal(press(p), "measure", p[0] + ", recorded in 0.8.7"); same(rows(N, "measure"), rows(O, "measure"));
  N.resetAll(); N.setPreset("altium"); N.addBinding("measure", N.chordFromEvent(event(p)), "", N.chordFromEvent(event(p), true));
  assert.equal(press(p), "measure", p[0] + ", recorded here"); now.read(now.text()); assert.equal(press(p), "measure", p[0] + ", recorded here and reloaded");
  old.read(now.text()); assert.equal(pressOld(p), "measure", p[0] + ", recorded here, pressed in 0.8.7");
}
// The key shown is the key that works, and nothing else runs.
N.resetAll(); N.setPreset("altium");
for (const [p, key, state] of [[PRESS[0], "/"], [PRESS[3], "3"], [PRESS[5], "Mod+Alt+Z"], [["German Ctrl+=", "=", "Digit0", "ctrl", "shift"], "Mod+="], [["French Ctrl+3", "\"", "Digit3", "ctrl"], "Mod+3"], [PRESS[7], "Mod+Shift+7"],
  [["French routing 3", "3", "Digit3", "shift"], "3", {...idle, tool: "route", interactive: true, canProperties: true}], [["Russian Ctrl+Z", "я", "KeyZ", "ctrl"], "Mod+Z"]]) {
  const id = N.resolve(key, state || idle); assert.ok(id && id !== "prefix", key); assert.equal(press(p, state), N.command(id).action, p[0] + " is shown as " + key);
}
for (const [p, text] of [[PRESS[0], "/"], [PRESS[3], "3"], [PRESS[5], "Mod+Alt+Z"], [PRESS[6], "Alt+A"], [PRESS[7], "Mod+Shift+7"]]) assert.equal(N.chordFromEvent(event(p)), text);
// Shift and a digit runs what it types where that has a key, and else the set's Shift and digit. No layout is asked.
const sheet = {...idle, kind: "schematic"}, routing = {...idle, tool: "route", interactive: true, canProperties: true};
for (const [what, key, code, state, runs] of [["US Shift+1", "!", "Digit1", idle, "selmem-add-1"], ["US Shift+3 while routing", "#", "Digit3", routing, "selmem-add-3"], ["UK Shift+3", "£", "Digit3", idle, "selmem-add-3"], ["German Shift+2", "\"", "Digit2", idle, "selmem-add-2"],
  ["US Shift+8 on a board", "*", "Digit8", idle, "layer-signal-next"], ["US Shift+8 on a sheet", "*", "Digit8", sheet, "selmem-add-8"], ["German Shift+7", "/", "Digit7", idle, "search"],
  ["French 1", "1", "Digit1", idle, "view-planning"], ["French 3 while routing", "3", "Digit3", routing, "route-width"], ["French 1 on a sheet", "1", "Digit1", sheet, ""], ["French 5 on a sheet", "5", "Digit5", sheet, ""]])
  assert.equal(press([what, key, code, "shift"], state), runs, what);
assert.equal(press(["US 1", "1", "Digit1"]), "view-planning"); assert.equal(press(["French &", "&", "Digit1"]), "");
for (const set of SETS) { N.setPreset(set); assert.equal(press(["German Ctrl++", "+", "BracketRight", "ctrl"]), "zoom-in", "German Ctrl++ in " + set); }
N.setPreset("altium");
// A Shift and digit recorded for another command is listed as a clash, and wins.
N.addBinding("measure", N.chordFromEvent(event(["", "!", "Digit1", "shift"]))); assert.equal(press(["", "!", "Digit1", "shift"]), "measure");
assert.ok(N.conflicts().some(c => c.key === "Shift+1" && [c.a.command, c.b.command].includes("measure"))); N.resetAll();
// With Ctrl, a press goes on running what it ran in 0.8.7.
assert.equal(press(["French Ctrl+Shift+:", "/", "Period", "ctrl", "shift"]), "shortcuts");
N.setPreset("modern"); for (const p of [["German Ctrl+Shift+#", "'", "Backslash", "ctrl", "shift"]]) { O.resetAll(); O.setPreset("modern"); assert.ok(pressOld(p)); assert.equal(press(p), pressOld(p)); } N.setPreset("altium");
// The user's own key wins over a set's, and the clash is listed. A press that an older key already has keeps its name.
N.addBinding("measure", "/"); assert.equal(press(PRESS[0]), "measure"); assert.ok(N.conflicts().some(c => c.key === "/" && [c.a.command, c.b.command].includes("measure")));
N.resetAll(); N.addBinding("measure", "Shift+/"); N.addBinding("grid", N.chordFromEvent(event(PRESS[0])), "", N.chordFromEvent(event(PRESS[0]), true));
assert.ok(N.conflicts().some(c => [c.a.command, c.b.command].sort().join() === "grid,measure"));

// What a French digit key types with Ctrl, recorded for a command, is that command's; the tab has the key where it cannot run.
N.resetAll(); N.setPreset("modern"); for (const [typed, digit] of [["\"", 3], ["'", 4]]) {
  const p = ["French Ctrl+" + digit, typed, "Digit" + digit, "ctrl"]; assert.equal(press(p), "doc-tab-" + digit);
  N.addBinding("measure", "Mod+" + typed, "pcb", "Mod+" + digit); now.read(now.text()); assert.equal(press(p), "measure", p[0]); assert.equal(N.chordFromEvent(event(p)), "Mod+" + typed); assert.equal(press(p, sheet), "doc-tab-" + digit); N.resetAll(); N.setPreset("modern");
}

// Pan given one more key in 0.8.7: the whole list there is the user's, and Space still turns what is selected or held, waits for a
// drag at rest, and pans with nothing to turn. The same for a key that turns, given to Pan here; that is no clash.
for (const set of SETS) for (const kind of ["pcb", "schematic"]) {
  O.resetAll(); O.setPreset(set); O.addBinding("pan-hold", "Q"); now.read(old.text());
  const at = f => N.stateOf({kind, canvas: true, count: 1, rotatable: true, ...f}), space = event(["", " ", "Space"]), turns = set === "modern" ? "pan-hold" : "rotate-ccw", what = "Space in 0.8.7's " + set + " on a " + kind;
  for (const f of [{}, {held: true}, {held: true, sticky: true}, {tool: "move-object", held: true}, {tool: "place", count: 0, held: true}, {view3d: kind === "pcb"}]) assert.equal(N.resolve("Space", at(f)), turns, what + " " + JSON.stringify(f));
  assert.equal(N.pansToo(space, at()), true, what); assert.equal(N.resolve("Space", at({count: 0, rotatable: false})), "pan-hold", what);
}
N.resetAll(); N.setPreset("kicad"); same(N.checkKey("R", "", "pan-hold").clashes, []); N.addBinding("pan-hold", "R");
for (const kind of ["pcb", "schematic"]) { const at = N.stateOf({kind, canvas: true, count: 1, rotatable: true}); assert.equal(N.resolve("R", at), "rotate-ccw"); assert.equal(N.pansToo(event(["", "r", "KeyR"]), at), true); }
same(N.conflicts(), []); N.resetAll(); N.setPreset("altium");

// ---- 7. Mistakes are named and nothing is dropped for them
const said = d => N.importJSON({format: "atrium-keys", ...d}).join("\n");
assert.match(said({preset: "emacs", bindings: {}}), /^“emacs” is not a key set/); assert.match(said({bindings: {save: "Mod+S"}}), /^save: its keys are not a list/);
assert.match(said({bindings: {"no-such-command": ["Alt+9"]}}), /^no-such-command: no command/); assert.ok(JSON.parse(N.exportJSON()).bindings["no-such-command"]);
assert.match(said({bindings: {save: [{key: "F18", when: "pbc && selection"}, "Mod+S"]}}), /^save: Unknown context “pbc”/);
N.addBinding("save", X); same(rows(N, "save").sort(), [X, "F18 [pbc && selection]", "Mod+S"], "a doubtful key is kept and blocks no other");
assert.equal(said({bindings: {save: [{key: "Alt+9", when: "pcb && selection.count >= 2 && tool == route && !sticky"}]}}), "");
assert.throws(() => N.setWhen("save", 0, "pbc"), /Unknown context “pbc”/);
assert.throws(() => N.importJSON({format: "atrium-keys", version: 2}), /newer Waffle/);
const newer = JSON.stringify({format: "atrium-keys", version: 2, preset: "kicad", bindings: {save: ["F9"]}, more: 1});
now.read(newer); assert.equal(N.preset(), "kicad"); N.addBinding("undo", X); assert.ok(rows(N, "undo").includes(X)); assert.equal(now.text(), newer, "a newer file is left as it is");
console.log("PASS custom keys: " + ids.length + " commands in " + SETS.length + " sets, " + Object.keys(CHANGES).length + " kinds of change made in 0.8.7, round trips, " + PRESS.length + " layout presses and named mistakes.");
