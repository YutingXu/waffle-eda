"use strict";
// The rule of locked objects (Waffle.locks in app/kernel/model/model.js) and what the undo journal and the hosts
// without one say an edit did to them. tests/editor/browser-object-locks.cjs holds the editor to it, action by action.
const assert = require("node:assert/strict");
const WaffleCommandsHeadless = require("../support/command-host.cjs");
const fs = require("node:fs"), path = require("node:path");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const {appFile, inventoryFrom} = require("../support/app-source-paths.cjs");
for (const name of ["model", "parts", "spatial", "sch-objects", "hierarchy", "altium-rules", "net-intent", "signals", "undo-store", "commit", "headless-keeper", "atrium-api", "proposal", "rules", "more-rules", "legacy-command-contract", "commands-headless",
  "pcb-edit", "router", "pcb-pours", "length-tuning", "bus-route", "annotate", "testpoint-manager", "eco", "xsignals", "component-swap", "project-session"]) require(appFile(name + ".js"));
const A = Waffle, U = WaffleUndoStore, J = WaffleJournal, L = A.locks;
globalThis.ATRIUM_UNDO_VERIFY = "throw";
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
const via = (id, x, o = {}) => ({id, kind: "via", x, y: 0, diameter: .6, drill: .3, net: "N", layer: "Multi", ...o});
const DEF = {id: "x", name: "R", category: "R", prefix: "R", value: "1k", symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}], shapes: []},
  footprint: {name: "R", pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}], shapes: []}};
const board = items => { const p = A.project("Locks", [DEF]), d = p.documents.find(x => x.kind === "pcb"); d.items = items; return {p, d}; };
const ids = list => list.map(i => i.id).sort();

// The fields a lock leaves open. A field is added here, and to Waffle.locks.OPEN, only by a decision about locks.
const OPEN = ["ref", "designatorLocked", "link", "value", "parameters", "paramShow", "partChoices", "boundTo", "dnp", "pinNets", "unit", "part", "unionId", "groupId", "pourIndex", "priority", "copperBasis"];
test("a lock holds every field of an object but the open ones", () => {
  const before = via("a", 1, {locked: true}), refused = after => { L.begin(); return ids(L.refused([{before, after}])); };
  assert.deepEqual(refused({...before, x: 2}), ["a"], "changed");
  assert.deepEqual(refused(null), ["a"], "removed");
  assert.deepEqual(refused({...before, note: "n"}), ["a"], "a field added");
  assert.deepEqual(refused({...before, x: 2, locked: undefined}), [], "unlocked in the same edit");
  assert.deepEqual(refused({locked: true, ...before}), [], "the same fields in another order");
  assert.deepEqual(refused({...before, dnp: undefined}), [], "an absent field");
  assert.deepEqual(Object.keys(L.OPEN).sort(), [...OPEN].sort());
  for (const field of OPEN) assert.deepEqual([L.holds(field), refused({...before, [field]: {}})], [false, []], field + " is open");
  for (const field of ["x", "y", "angle", "mirror", "layer", "net", "points", "width", "diameter", "drill", "def", "footprintName", "shelved", "clearance", "a field added later"])
    assert.deepEqual([L.holds(field), refused({...before, [field]: "Z"})], [true, ["a"]], field + " is held");
  assert.deepEqual(refused({...before, value: "2k", x: 2}), ["a"], "an open field beside a held one");
  L.begin();
  assert.deepEqual(L.refused([{before: via("a", 1), after: {...via("a", 2), locked: true}}]), [], "locked by the edit that changes it");
  assert.equal(L.message([{kind: "part", ref: "R1"}]), "R1 is locked — unlock in Inspector");
  assert.equal(L.message([{kind: "via", net: "N"}, {kind: "track"}]), "2 objects are locked — unlock in Inspector");
});

test("an edit of several objects takes the unlocked ones and counts the rest", () => {
  const free = via("a", 1), held = via("b", 2, {locked: true}), tied = o => [{...free, unionId: "u"}, {...held, unionId: "u"}, ...o];
  const says = (items, o) => { const {items: taken, kept, refusal} = L.group(items, o); return [ids(taken), kept, refusal]; };
  assert.deepEqual(says([free]), [["a"], "", null]);
  assert.deepEqual(says([free, held]), [["a"], " (1 locked kept)", null]);
  assert.deepEqual(says([held]), [[], " (1 locked kept)", "N via is locked — unlock in Inspector"]);
  assert.deepEqual(says(tied([via("c", 3)])), [[], " (1 locked kept)", "Grouped objects stay together. N via is locked — unlock in Inspector"]);
  assert.deepEqual(says(tied([]), {moves: new Set()}), [["a"], " (1 locked kept)", null], "an edit that moves nothing may part a union");
  assert.deepEqual(says(tied([via("c", 3)]), {moves: new Set(["c"])}), [["a", "c"], " (1 locked kept)", null], "so may one that moves other objects");
  assert.deepEqual([L.kept(0), L.kept(2, {opened: 1}), L.kept(2, {opened: 3})], ["", " (2 locked kept, 1 connection opened)", " (2 locked kept, 3 connections opened)"]);
  assert.deepEqual([L.kept(1, {followed: [{kind: "wire"}]}), L.kept(0, {followed: [{kind: "wire"}, {kind: "dimension"}]})], [" (1 locked kept, 1 locked wire followed)", " (2 locked objects followed)"]);
  assert.equal(L.message([{kind: "netlabel", text: "SIG"}]), "SIG is locked — unlock in Inspector");
});

test("what is kept is counted once the edit has settled, from where each locked object ended", () => {
  const wire = (id, x) => ({id, kind: "wire", points: [[0, 0], [x, 0]], locked: true}), w = wire("w", 1), z = wire("z", 1);
  const dim = {id: "d", kind: "graphic", points: [[0, 0], [1, 0]], dimension: {refs: [null, null]}, locked: true}, items = [via("a", 1), w, z, dim];
  const edit = (...moved) => { L.begin(); L.automatic("attached", [w]); return ids(L.refused(moved.map(i => ({before: i, after: wire(i.id, 3)})))); };
  const all = L.group(items), parts = L.group([items[0]]);
  assert.deepEqual([all.kept, parts.kept], [" (3 locked kept)", ""], "no edit yet");
  assert.deepEqual([edit(w, z), ids(L.followed())], [["z"], ["w"]], "only what is attached may follow in the edit");
  assert.deepEqual([all.kept, parts.kept], [" (2 locked kept, 1 locked wire followed)", " (1 locked wire followed)"]);
  L.settled([{before: dim, after: {...dim, points: [[0, 0], [1 + 1e-9, 0]], dimension: {...dim.dimension, anchor: [[0, 0], [1, 0]]}}}]);
  assert.equal(parts.kept, " (1 locked wire followed)", "rounding and the note of where a dimension was are no move");
  L.settled([{before: dim, after: {...dim, points: [[0, 0], [2, 0]]}}, {before: z, after: {...z, locked: undefined, points: []}}, {before: z, after: null}]);
  assert.deepEqual([all.kept, parts.kept], [" (1 locked kept, 2 locked objects followed)", " (2 locked objects followed)"], "what follows from the edit counts; an object unlocked or gone does not");
  L.settled([{before: w, after: w}]);
  assert.equal(parts.kept, " (1 locked object followed)", "back where it was: it did not move");
  const next = L.group(items);
  assert.equal(next.kept, " (3 locked kept)", "the next edit starts from here");
  assert.deepEqual([edit(), next.kept], [[], " (3 locked kept)"], "attached, but it stayed");
});

test("automatic work is declared for the edit in progress, whole or by object, with a reason from the list", () => {
  const change = id => ({before: via(id, 1, {locked: true}), after: via(id, 2, {locked: true})}), both = [change("a"), change("b")];
  L.begin(); L.automatic("attached", [{id: "a"}]);
  assert.deepEqual(ids(L.refused(both)), ["b"]);
  L.automatic("synced");
  assert.deepEqual(L.refused(both), []);
  L.begin();
  assert.deepEqual(ids(L.refused(both)), ["a", "b"], "the next edit starts without it");
  assert.equal(L.declared("restored", () => 7)(), 7);
  assert.deepEqual(L.refused(both), []);
  assert.throws(() => L.automatic("because"), /Unknown automatic edit/);
  for (const [why, text] of Object.entries({...L.AUTOMATIC, ...L.OPEN})) assert.ok(text.length > 15, why + " says why");
});

// Both readers of an edit: the journal's (with what the edit declared, and without) and the one for hosts without it.
test("the changed and removed locked objects are found, declared or not, and through later edits", () => {
  const {p, d} = board(["a", "b", "c", "d", "e"].map((id, n) => via(id, n, id === "c" ? {} : {locked: true})));
  const history = [], future = [];
  U.reset(); U.mark(p, {}); U.prime();
  const edit = (fn, hint) => {
    const before = U.mark(p, {}), held = L.held(p);
    const touched = fn() || hint;
    const said = [ids(J.lockedChanges(touched).map(c => c.before)), ids(J.lockedChanges(undefined).map(c => c.before)), ids(L.changes(held, p).map(c => c.before))];
    assert.deepEqual(said[0], said[1], "declared as undeclared"); assert.deepEqual(said[1], said[2], "the journal as the copy");
    U.checkpoint(history, future, before, "e"); J.record(p, touched);
    return said[0];
  };
  const item = id => d.items.find(i => i.id === id), hint = (...xs) => ({doc: d, items: xs});
  assert.deepEqual(edit(() => { item("a").x = 9; return hint(item("a")); }), ["a"]);
  assert.deepEqual(edit(() => { item("c").x = 9; return hint(item("c")); }), [], "an unlocked one");
  assert.deepEqual(edit(() => { const b = item("b"); d.items.splice(1, 1); return hint(b); }), ["b"], "removed");
  assert.deepEqual(edit(() => { d.items = d.items.filter(i => i.id !== "d"); return hint(); }), ["d"], "removed and not named");
  assert.deepEqual(edit(() => { const was = item("e"), now = {...was, x: 7}; d.items[d.items.indexOf(was)] = now; return hint(now); }), ["e"], "replaced under its id");
  assert.deepEqual(edit(() => { item("c").locked = true; return hint(item("c")); }), [], "locking");
  assert.deepEqual(edit(() => { item("c").x = 3; return hint(item("c")); }), ["c"], "after it was locked");
  assert.deepEqual(edit(() => { delete item("c").locked; return hint(item("c")); }), ["c"], "unlocking is a change, which refused() allows");
  assert.deepEqual(edit(() => { item("c").x = 4; return hint(item("c")); }), [], "after it was unlocked");
  assert.deepEqual(edit(() => { const n = via("n", 5, {locked: true}); d.items.unshift(n); return hint(n); }), [], "added locked");
  assert.deepEqual(edit(() => { item("n").x = 6; return hint(item("n")); }), ["n"]);
  assert.deepEqual(edit(() => { d.items.reverse(); return {doc: d, items: [], order: true}; }), [], "reordered");
});

test("scripts: an edit of a locked object is refused whole, with the reason", () => {
  const {p} = board([via("a", 1, {locked: true}), via("b", 2)]), said = [];
  const h = WaffleAPI.headless(p, {extension: {id: "t", permissions: WaffleAPI.SCRIPT_PERMISSIONS}, info: t => said.push(t)});
  const items = () => h.project.documents.find(d => d.kind === "pcb").items, before = JSON.stringify(h.project);
  assert.equal(h.host.edit(() => { for (const i of items()) i.x += 1; }), false);
  assert.equal(JSON.stringify(h.project), before);
  assert.deepEqual([h.steps.length, h.host.revision(), said], [0, 0, ["N via is locked — unlock in Inspector"]]);
  assert.notEqual(h.host.edit(() => { items()[1].x = 5; }), false);
  assert.notEqual(h.host.edit(() => { delete items()[0].locked; items()[0].x = 5; }), false);
  assert.equal(h.steps.length, 2);
});

test("run_command: refused on a locked object, allowed with include_locked, to unlock and beside one", () => {
  const parts = () => board([{id: "a", kind: "part", def: "x", ref: "R1", value: "1k", x: 0, y: 0, angle: 0, locked: true}, {id: "b", kind: "part", def: "x", ref: "R2", value: "1k", x: 9, y: 0, angle: 0}]).p;
  const run = (name, args) => { const p = parts(), d = p.documents.find(x => x.kind === "pcb"); WaffleCommandsHeadless.run(p, name, {document_id: d.id, ...args}); return d.items; };
  assert.throws(() => run("swap_components", {ids: ["a", "b"]}), /R1 is locked/);
  assert.equal(new Set(run("union", {ids: ["a", "b"], op: "create"}).map(i => i.unionId || i.id)).size, 1, "a union takes a locked part");
  assert.equal(run("edit_components", {changes: [{component_id: "a", value: "2k"}]})[0].value, "2k", "a lock does not hold the value");
  assert.throws(() => run("edit_components", {changes: [{component_id: "a", value: "2k", x: 5}]}), /R1 is locked/);
  assert.equal(run("edit_components", {changes: [{component_id: "a", x: 5}], include_locked: true})[0].x, 5);
  assert.equal(run("edit_components", {changes: [{component_id: "b", value: "2k"}]})[1].value, "2k");
  assert.equal(run("set_locked", {ids: ["a"], locked: false})[0].locked, undefined);
});

test("length tuning leaves a locked track alone and counts it", () => {
  const tune = locked => {
    const {d} = board([20, 24, 30].map((x, n) => ({id: "t" + n, kind: "track", layer: "Top", width: .2, net: "D" + n, points: [[0, n * 6], [x, n * 6]], ...(locked && !n ? {locked: true} : {})})));
    d.lengthTuning = {version: 1, groups: [{name: "Bus", members: ["D0", "D1", "D2"], tolerance: .1}], targets: {"group:Bus": 30}};
    const r = WaffleLength.autoTune(d, new Map(), {style: "mitered", amplitude: 1, gap: .3});
    return [r.fixed.length, r.locked];
  };
  assert.deepEqual(tune(false), [2, []]);
  assert.deepEqual(tune(true), [1, ["t0"]]);
});

test("testpoints: assigned on unlocked vias, and a locked one keeps its assignment", () => {
  const {p, d} = board([via("a", 1, {locked: true, fabTestpoint: "Bottom"}), via("b", 5, {fabTestpoint: "Bottom"}), via("e", 9, {locked: true}), via("c", 13)]);
  d.rules = WaffleRules.create();
  const assigned = WaffleTestpointManager.autoAssign(d, new Map(), d.rules, {project: p, minCount: 3});
  assert.deepEqual([assigned.assigned, assigned.locked, ids(assigned.touched)], [1, 1, ["c"]]);
  delete d.items[3].fabTestpoint;
  const r = WaffleTestpointManager.clear(d, {kind: "fab"});
  assert.deepEqual([r.cleared, r.locked, ids(r.touched)], [1, 1, ["b"]]);
  assert.equal(d.items[0].fabTestpoint, "Bottom");
});

test("importing pin delays passes over locked parts and names them", () => {
  const part = (id, ref, o) => ({id, kind: "part", def: "x", ref, x: 0, y: 0, angle: 0, ...o}), {d} = board([part("a", "U1", {locked: true}), part("b", "U2")]);
  const r = WaffleXSignals.importPinDelays(d, "Designator,Pin,Delay (ps)\nU1,1,5\nU2,1,7");
  assert.deepEqual([r.parts, r.locked, d.items[0].pinDelays, d.items[1].pinDelays], [["U2"], ["U1"], undefined, {1: 7}]);
});

// Through the same gate as any edit: accepted, with the locked objects changed.
test("automatic work still reaches locked objects", () => {
  const through = (project, change, read) => {
    for (const d of project.documents) for (const i of d.items) i.locked = true;
    const h = WaffleAPI.headless(project, {extension: {id: "t", permissions: WaffleAPI.SCRIPT_PERMISSIONS}, info: t => assert.fail(t)});
    const before = JSON.stringify(read(h.project));
    assert.notEqual(h.host.edit(() => change(h.project)), false);
    assert.notEqual(JSON.stringify(read(h.project)), before);
  };
  const part = (p, kind, ref) => p.documents.find(d => d.kind === kind).items.find(i => i.ref === ref);
  const changed = WaffleParts.example(); part(changed, "schematic", "R1").value = "2 kΩ";
  through(changed, p => WaffleECO.update(p), p => part(p, "pcb", "R1").value);
  const unnumbered = WaffleParts.example(); part(unnumbered, "schematic", "R1").ref = "R?";
  through(unnumbered, p => WaffleAnnotate.apply(p, WaffleAnnotate.plan(p, {action: "annotate"})), p => p.documents[0].items.map(i => i.ref));
  const sheets = A.project("Sheets"), child = A.sheet("schematic", "Child"), top = sheets.documents.find(d => d.kind === "schematic");
  sheets.documents.push(child);
  child.items.push({...WaffleSchObjects.make("port", [0, 0], {text: "IN", io: "input"}), id: "port"});
  top.items.push({...WaffleSchObjects.make("sheetsymbol", [0, 0], {name: "U", sheet: child.id}), id: "symbol"});
  through(sheets, p => WaffleSchObjects.syncEntries(p.documents.find(d => d.id === top.id).items[0], p.documents.find(d => d.id === child.id)), p => p.documents.find(d => d.id === top.id).items);
  // Two parts swap places on a sheet; the locked wire on one pin follows it.
  const pins = [{number: "1", name: "1", x: -5.08, y: 0}, {number: "2", name: "2", x: 5.08, y: 0}], sheet = A.project("Swap", ["r", "c"].map(id => ({...DEF, id, symbol: {pins, shapes: []}}))), s = sheet.documents.find(d => d.kind === "schematic");
  s.items = [...["r", "c"].map((def, k) => ({id: "p" + k, kind: "part", def, ref: def.toUpperCase() + 1, value: "1k", x: 25.4 + k * 25.4, y: 25.4, angle: 0})), {id: "w", kind: "wire", locked: true, points: [[20.32, 25.4], [20.32, 40.64]]}];
  const h = WaffleAPI.headless(sheet, {extension: {id: "t", permissions: WaffleAPI.SCRIPT_PERMISSIONS}, info: t => assert.fail(t)}), live = h.project.documents.find(d => d.id === s.id);
  const plan = WaffleSwap.planSwap(live, new Map(h.project.library.map(d => [d.id, d])), ["p0", "p1"], {anchor: "origin"});
  assert.deepEqual(plan.wires.map(w => w.id), ["w"], plan.message);
  assert.notEqual(h.host.edit(() => WaffleSwap.apply(h.project, plan)), false);
  assert.deepEqual(h.project.documents.find(d => d.id === s.id).items[2].points[0], [45.72, 25.4], "a locked wire follows its pin");
  const {p: poured, d} = board([{id: "y", kind: "polygon", layer: "Top", net: "N", points: [[0, 0], [9, 0], [9, 9]]}]);
  through(poured, p => { p.documents.find(x => x.id === d.id).items[0].copperBasis = {layer: "Top"}; }, p => p.documents.find(x => x.id === d.id).items);
});

test("a stale dialog cannot dispatch an edit or fall back to a direct write", () => {
  let calls = 0, writes = 0;
  const host = {isCurrent: () => false, edit(fn) { calls++; fn(); }};
  const write = () => writes++;
  assert.throws(() => A.editOrThrow(host, write), /project or document changed/);
  assert.throws(() => A.editOrThrow({isCurrent:host.isCurrent}, write), /project or document changed/);
  assert.deepEqual([calls, writes], [0, 0]);
  host.isCurrent = () => true;
  A.editOrThrow(host, write);
  assert.deepEqual([calls, writes], [1, 1]);
  assert.throws(() => A.editOrThrow({edit:() => false}, write), /Nothing was changed/);
});

test("a refused edit gives the reason of the host it was made on", () => {
  const nav = Object.getOwnPropertyDescriptor(globalThis, "WaffleNavHost");
  globalThis.WaffleNavHost = {lastInfo: () => "Another host's status"};
  try {
    const {p, d} = board([]), session = {id: "window", project: p, projectEpoch: 1};
    const host = {activeProjectId: () => session.id, session: () => session, projectEpoch: () => 1, project: () => p, doc: () => d,
      edit: () => false, lastInfo: () => "U1 is locked"};
    for (const target of [host, WaffleProjectSession.command(host), WaffleProjectSession.command(host, {live: true})])
      assert.throws(() => A.editOrThrow(target, () => {}), {message: "U1 is locked"});
    assert.throws(() => A.editOrThrow({edit: () => false}, () => {}), {message: "Nothing was changed."});
  } finally { if (nav) Object.defineProperty(globalThis, "WaffleNavHost", nav); else delete globalThis.WaffleNavHost; }
});

// A panel that reports its own result must first learn that the edit was refused: an edit() used as a bare statement,
// followed in the same block by the panel's own line or by closing it, would report success. Editing calls that only use
// the status bar are safe, because the editor repeats the reason there. Local.edit writes the user's library, not the project.
test("no panel reports success after an edit it did not ask about", () => {
  const app = path.join(__dirname, "../../app"), REPORTS = /(?<![.\w])(say|message|done|notify\w*|setStatus)\(|\.update\(\{status|\.say\(|\bd(lg|ialog)?\.close\(|sctx\.close\(/;
  // The end of the bracket or string that starts at i.
  const close = (s, i) => {
    for (let depth = 0, quote = null; i < s.length; i++) {
      const c = s[i];
      if (quote) { if (c === "\\") i++; else if (c === quote) quote = null; }
      else if (c === '"' || c === "'" || c === "`") quote = c;
      else if ("({[".includes(c)) depth++;
      else if (")}]".includes(c) && --depth <= 0) return i + 1;
    }
    return s.length;
  };
  const found = [];
  for (const name of inventoryFrom().values()) {
    if (!name.endsWith(".js") || /worker-source|vendor|\.min\./.test(name)) continue;
    const s = fs.readFileSync(path.join(app, name), "utf8");
    for (const call of s.matchAll(/(?<![\w$.#])((?:[\w$]+\??\.)+edit\??\.?)\(/g)) {
      if (call[1] === "Local.edit" || /(=|return|\(|&&|\|\||!|\?|:|=>|,|function|async)\s*$/.test(s.slice(Math.max(0, call.index - 40), call.index))) continue;
      const end = close(s, call.index + call[0].length - 1);
      let rest = s.slice(end, end + 230), depth = 0;
      for (let i = 0; i < rest.length; i++) { if ("{(".includes(rest[i])) depth++; else if ("})".includes(rest[i]) && --depth < 0) { rest = rest.slice(0, i); break; } }
      if (REPORTS.test(rest)) found.push(name + ":" + s.slice(0, call.index).split("\n").length + " " + rest.trim().slice(0, 90));
    }
  }
  assert.deepEqual(found, [], "use Waffle.editOrThrow, or ask whether edit() returned false");
});

test("lockedChanges handles missed hints, id-mutation bypass, shallow-copied docs, and whole-doc removal", () => {
  const {p, d} = board([{id: "lk-doc", kind: "track", layer: "Top", width: 0.2, points: [[0, 0], [5, 0]], locked: true},
    {id: "other", kind: "track", layer: "Top", width: 0.2, points: [[0, 5], [5, 5]]}]);
  WaffleUndoStore.reset();
  WaffleUndoStore.mark(p);
  // 1. Missed-hint edit of locked item is reported.
  d.items[0].width = 0.5;
  assert.ok(WaffleJournal.lockedChanges({doc: d, items: [d.items[1]]}).some(h => h.before?.id === "lk-doc" && h.after?.width === 0.5), "missed-hint edit of locked item is reported");
  d.items[0].width = 0.2;
  // 2. Mutating locked item's id to an unlocked item's id before removing it cannot bypass lock check.
  const lockedItem = d.items[0];
  lockedItem.id = "other";
  d.items.splice(0, 1);
  assert.ok(WaffleJournal.lockedChanges().some(h => h.before?.id === "lk-doc" && h.after === null), "id-mutation before removal still reports locked item removed");
  lockedItem.id = "lk-doc";
  d.items.unshift(lockedItem);
  // 3. Shallow-copied document with same id is compared against its items (no false lock violation).
  const idx = p.documents.indexOf(d);
  p.documents[idx] = {...d, items: [...d.items, {id: "added", kind: "track", layer: "Top", width: 0.2, points: [[1, 1], [2, 2]]}]};
  assert.deepEqual(WaffleJournal.lockedChanges(), [], "shallow-copied doc with unchanged locked item produces no false lock violation");
  // 4. Deleting a document whole matches settled Waffle.locks.changes policy (no per-item lock violation).
  p.documents.splice(idx, 1);
  assert.deepEqual(WaffleJournal.lockedChanges(), [], "whole-document removal matches Waffle.locks.changes policy");
  WaffleUndoStore.reset();
});

console.log("PASS object locks: " + passed + " tests");
