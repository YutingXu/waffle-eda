"use strict";
// Undo store declared edits and content hashes (app/kernel/transactions/undo-store.js). Random edit sequences on a board
// and on a multi-sheet hierarchical project, each edit recorded from what it declares (items changed,
// added and removed, fields of a document or the project, the library), with a few undeclared edits
// and derived changes mixed in; then undo all the way back must give the original bytes, redo all the
// way forward the final bytes, and random jumps each step's bytes.
// Verification runs in "throw" mode: every declared sync is followed by a full comparison that must
// find nothing more, and every undo/redo checks the restored root hash against the state's. The hash
// kept from edit to edit must equal one worked out afresh. Also: an incomplete declaration is caught
// and still recorded; a declared record costs what it changed on the 25.6k-object board, whether it
// moves, adds or removes. And, with verification off, edits whose declaration is short, wrong or absent and
// changes nobody declares: Undo and Redo lose nothing.
// The writers several commands share declare their own changes.
// Runs under Node and JavaScriptCore (scripts/test-jsc.sh undo-touched).
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "parts", "spatial", "connectivity", "sch-objects", "hierarchy", "multichannel", "undo-store"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
require("../schematic/sch-bench-project.js"); require("../pcb/dense-board.js");
const U = WaffleUndoStore, J = WaffleJournal;
globalThis.ATRIUM_UNDO_VERIFY = "throw";
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
const json = x => JSON.stringify(x);
const clock = () => globalThis.performance.now();
let seed = 1;
const rnd = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor(seed / 2147483648 * n); };

// The editor's use of the store: mark before, checkpoint, record with the touched set.
function editor(project) {
  U.reset();
  const history = [], future = [];
  const mark = () => U.mark(project, {current: "x"});
  U.mark(project, {}); U.prime();
  return {history, future, get project() { return project; },
    edit(fn, hint) { const before = mark(); fn(); U.checkpoint(history, future, before, "e"); J.record(project, hint); },
    derive(fn) { fn(); J.touch(project); J.sync(); },
    // As the editor restores: a touch that says it follows the restore. The sync then compares the whole
    // project with the shadow the replay left, which must find nothing.
    go(n) { const here = mark(), t = U.jump(history, future, here, n); if (!t) return null; project = J.root(); J.touch(project, undefined, true); J.sync(); return t; }};
}

// One random edit of the library and the definitions it names: one changed in place, one added, one
// removed, one replaced under its id (both named), two changed (one by id) with an object, one put in
// the middle of the list, two removed from the middle and one appended.
function libraryEdit(E, d, it) {
  const L = E.project.library, j = rnd(L.length), def = L[j], c = rnd(7), made = () => ({...L[rnd(L.length)], id: "def" + seed + "." + rnd(1e6)});
  if (c === 0) return E.edit(() => { def.note = "lib" + rnd(99); }, {library: [def]});
  if (c === 1) { const n = made(); return E.edit(() => { L.push(n); }, {library: [n]}); }
  if (c === 2 && L.length > 3) return E.edit(() => { L.splice(j, 1); }, {library: [def]});
  if (c === 3) { const n = {...def, note: "replaced" + rnd(9)}; return E.edit(() => { L[j] = n; }, {library: [def, n]}); }
  if (c === 4) { const n = made(); return E.edit(() => { L.splice(j, 0, n); }, {library: [n]}); }
  if (c === 5 && L.length > 6) {
    const a = L[rnd(L.length)], b = L[rnd(L.length)], n = made();
    return E.edit(() => { L.splice(L.indexOf(a), 1); if (L.includes(b)) L.splice(L.indexOf(b), 1); L.push(n); }, {library: [a, b, n]});
  }
  const other = L[rnd(L.length)];
  return E.edit(() => { def.note = "a" + rnd(9); other.value = "v" + rnd(9); if (it) it.x = (it.x || 0) + 1; }, [{library: [def.id, other]}, ...(it ? [{doc: d, items: [it]}] : [])]);
}

// One random edit: what it does and the hint it reports (undefined: unhinted, a full comparison).
function randomEdit(E, docs) {
  const p = E.project, d = docs()[rnd(docs().length)], items = d.items, it = items[rnd(items.length)], k = rnd(21);
  const fresh = () => ({id: "n" + seed + "." + rnd(1e6), kind: "via", x: rnd(100), y: rnd(100), net: "N" + rnd(9)});
  if (!it || k === 0) return E.edit(() => items.push({id: "n" + seed, kind: "via", x: rnd(100), y: rnd(100), net: "N" + rnd(9)}), {doc: d, items: []});
  if (k === 1) return E.edit(() => { d.items = items.filter(i => i !== it); }, {doc: d, items: []});
  if (k === 2) return E.edit(() => items.splice(rnd(items.length), 1), {doc: d, items: []});
  if (k === 3) { const others = [0, 1, 2].map(() => items[rnd(items.length)]); return E.edit(() => { for (const o of others) o.x = (o.x || 0) + 1; it.flag = !it.flag; }, {doc: d, items: [it, ...others]}); }
  if (k === 4) return E.edit(() => { if (it.points) it.points[0][0] += 0.5; else it.y = (it.y || 0) - 0.25; }, {doc: d, items: [it]});
  if (k === 5) return E.edit(() => { delete it.net; it.note = "n" + rnd(5); }, {doc: d, items: [it]});
  if (k === 6) { const d2 = docs()[rnd(docs().length)], o = d2.items[rnd(d2.items.length)]; return E.edit(() => { it.x = (it.x || 0) + 2; if (o) o.x = (o.x || 0) - 2; }, [{doc: d, items: [it]}, {doc: d2, items: o ? [o] : []}]); }
  if (k === 7) return E.edit(() => { const def = p.library[rnd(p.library.length)]; def.note = "lib" + rnd(9); }, {library: true, doc: d, items: []});
  if (k === 8) return E.edit(() => { d.grid = [0.25, 0.5, 1.27][rnd(3)]; }, {doc: d, items: []});   // a plain value of a declared document: seen regardless
  if (k === 9) return E.edit(() => { it.x = (it.x || 0) + 3; d.items = [...d.items.slice(1), d.items[0]]; }, {doc: d, items: [it]});   // reorder
  if (k === 10) return E.edit(() => { p.parameters = {...(p.parameters || {}), Rev: "r" + rnd(9)}; });   // unhinted
  if (k === 11) return E.derive(() => { it.derived = rnd(9); });   // a derived change in place (unhinted, no step)
  if (k === 12) { const j = rnd(items.length), old = items[j]; return E.edit(() => { items[j] = {...old, id: "r" + seed}; }, {doc: d, items: [old]}); }   // one element in place of another: the one that left is named
  // Structure the edit names: an item removed, one removed and two appended (as a reroute does), one put in the middle.
  // Definitions the edit names: one changed in place, one added, one removed, one replaced under its id (both named), two changed.
  if (k === 13) return libraryEdit(E, d, it);
  if (k === 14) { const j = rnd(items.length), x = items[j]; return E.edit(() => { items.splice(j, 1); }, {doc: d, items: [x]}); }
  if (k === 15) { const j = rnd(items.length), x = items[j], a = fresh(), b = fresh(); return E.edit(() => { items.splice(j, 1); items.push(a, b); it.x = (it.x || 0) + 1; }, {doc: d, items: [x, a, b, it]}); }
  if (k === 16) { const a = fresh(); return E.edit(() => { items.splice(rnd(items.length), 0, a); }, {doc: d, items: [a]}); }
  if (k === 17) { const xs = [0, 1, 2].map(() => items[rnd(items.length)]).filter((x, i, l) => x && l.indexOf(x) === i); return E.edit(() => { d.items = d.items.filter(i => !xs.includes(i)); }, {doc: d, items: xs}); }
  // Fields the edit names: a document's (a whole field, and one inside it), and the project's.
  if (k === 18) return E.edit(() => { d.meta ||= {a: 0, list: [{v: 1}]}; d.meta.list[0].v = rnd(99); }, {doc: d, fields: ["meta"]});
  if (k === 19) return E.edit(() => { const pours = d.pcbDrawing?.pours; if (pours) pours[0].count = rnd(99); else { d.meta ||= {a: 0, list: [{v: 1}]}; d.meta.a = rnd(99); } }, {doc: d, fields: [d.pcbDrawing?.pours ? "pcbDrawing.pours" : "meta.a"]});
  if (k === 20) return E.edit(() => { p.tags ||= {list: [{t: 0}]}; p.tags.list[0].t = rnd(99); it.x = (it.x || 0) + 1; }, [{fields: ["tags"]}, {doc: d, items: [it]}]);
  return E.edit(() => { it.x = (it.x || 0) + 1; it.extra = {deep: [rnd(5), {k: rnd(3)}]}; }, {doc: d, items: [it]});
}

function exact(name, project, docs, steps) {
  const E = editor(project), states = [json(project)];
  for (let s = 0; s < steps; s++) {
    randomEdit(E, docs);
    states.length = E.history.length + 1; states[E.history.length] = json(E.project);
    if (s % 7 === 0) { const kept = J.hash(); assert.equal(kept, J.hash(true), name + ": the hash kept from edit to edit equals one worked out afresh (step " + s + ")"); }
    // An occasional undo or redo mid-sequence (the next edit then forks a branch).
    if (s % 17 === 16) { E.go(-1); assert.equal(json(E.project), states[E.history.length], name + ": undo mid-sequence"); }
  }
  const last = json(E.project), n = E.history.length;
  while (E.go(-1)) assert.equal(json(E.project), states[E.history.length], name + ": undo to step " + E.history.length);
  assert.equal(json(E.project), states[0], name + ": undo all the way back gives the original bytes");
  while (E.go(1)) assert.equal(json(E.project), states[E.history.length], name + ": redo to step " + E.history.length);
  assert.equal(E.history.length, n); assert.equal(json(E.project), last, name + ": redo all the way gives the final bytes");
  for (let j = 0; j < 30; j++) {
    const to = rnd(n + 1), d = to - E.history.length;
    if (d) E.go(d);
    assert.equal(json(E.project), states[to], name + ": jump to step " + to);
  }
  const st = {...J.stats(), ...U.stats()};
  assert.equal(st.missed, 0, name + ": every hint was complete"); assert.equal(st.mismatch, 0);
  assert.ok(st.scoped > steps / 2 && st.verified > n, name + ": hinted syncs " + st.scoped + ", hash checks " + st.verified);
  // A list's structure was read from the declared items alone, and compared in full where they did not bear it out.
  assert.ok(st.told > steps / 20 && st.structure > st.told, name + ": " + st.told + " of " + st.structure + " structural syncs read from the declaration");
  return st;
}

test("board: random hinted edits, undo/redo all the way and jumps reproduce every state's bytes", () => {
  const p = Waffle.project("Board", WaffleParts.catalogue), old = p.documents.find(x => x.kind === "pcb");
  const {d} = makeWaffleBenchmarkBoard(40); p.documents = p.documents.map(x => x === old ? d : x);
  d.pcbDrawing = {pours: [{polygon: "g", net: "GND", layer: "Top", bounds: [0, 0, 5, 5], count: 1, data: "A".repeat(9000)}]};
  seed = 11;
  exact("board", p, () => p.documents.filter(x => x.kind === "pcb"), 400);
});

test("multi-sheet project: random hinted edits across sheets reproduce every state's bytes", () => {
  const {project} = makeAtriumSchBenchProject({sheets: 6, cells: 4, channels: 2});
  seed = 23;
  const st = exact("sheets", project, () => project.documents.filter(x => x.kind === "schematic"), 400);
  assert.ok(st.records > 0);
});

test("an incomplete hint is caught by verification and still recorded", () => {
  const p = Waffle.project("Board", WaffleParts.catalogue), d = p.documents.find(x => x.kind === "pcb");
  d.items.push({id: "a", kind: "via", x: 1, y: 1}, {id: "b", kind: "via", x: 2, y: 2});
  const E = editor(p), before = json(p);
  assert.throws(() => E.edit(() => { d.items[0].x = 5; d.items[1].x = 6; }, {doc: d, items: [d.items[0]]}), /did not report/);
  assert.equal(J.stats().missed, 1);
  E.go(-1);
  assert.equal(json(E.project), before, "the unreported change is still undone");
  globalThis.ATRIUM_UNDO_VERIFY = false;
  E.edit(() => { d.items[1].y = 9; }, {doc: d, items: []});   // without verification it is not seen until a full sync
  assert.equal(J.stats().missed, 1, "nothing more counted");
  J.touch(p); J.sync();   // the fallback: a full comparison records it
  assert.equal(J.stats().missed, 1); assert.equal(d.items[1].y, 9);
  globalThis.ATRIUM_UNDO_VERIFY = "throw";
});

// The rule every caller relies on: whatever an edit changed, whatever it said about it and whatever a listener changed
// behind it, Undo all the way back gives the first bytes, or those of the last release, a state left or reached once has
// the same bytes whenever Undo, Redo or a branch switch returns to it, and a change made outside stays. A change nobody
// declared belongs to the last step made before it is found, so only a state first reached over one may hold less than it
// did. Where everything is declared, by the edit or by the writer itself, every state is exact. What a listener writes
// after an Undo or Redo is no part of the state it reached: Redo from there leaves it out.
test("Undo and Redo lose nothing whatever an edit declares", () => {
  globalThis.ATRIUM_UNDO_VERIFY = false;
  const pick = l => l[rnd(l.length)], count = {undo: 0, redo: 0, branch: 0, outside: 0, release: 0, followed: 0, said: 0, missed: 0};
  // One change of an object, a list, a field or a definition anywhere, and the hint that names it.
  function write(p) {
    const d = pick(p.documents), it = pick(d.items), def = pick(p.library), k = rnd(9);
    if (k === 0) { it.x = (it.x || 0) + 1; return {doc: d, items: [it]}; }
    if (k === 1) { it.deep = {a: [rnd(99)]}; return {doc: d, items: [it]}; }
    if (k === 2) { const n = {id: "n" + seed, kind: "via", x: rnd(9), y: 1}; d.items.splice(rnd(d.items.length), 0, n); return {doc: d, items: [n]}; }
    if (k === 3 && d.items.length > 5) { d.items.splice(d.items.indexOf(it), 1); return {doc: d, items: [it]}; }
    if (k === 4) { (d.drcWaivers ??= []).push({id: "w" + seed, ruleId: "r"}); return {doc: d, fields: ["drcWaivers"]}; }
    if (k === 5) { p.rules.list[0].gap++; return {fields: ["rules"]}; }
    if (k === 6) { def.note = "n" + seed; return {library: [def]}; }
    if (k === 7 && d.drcWaivers?.length) { d.drcWaivers[0].ruleId = "r" + seed; return {doc: d, fields: ["drcWaivers"]}; }
    d.grid = 1 + rnd(9); d.meta = {list: [rnd(99)]}; return {doc: d, fields: ["grid", "meta"]};
  }
  function sequence(careful) {
    U.reset();
    const p = Waffle.project("Any", WaffleParts.catalogue), {d} = makeWaffleBenchmarkBoard(20), history = [], future = [], bytes = new Map(), known = new Set();
    p.documents = [p.documents[0], d]; p.documents[0].items.push({id: "a", kind: "junction", x: 1, y: 1}, {id: "b", kind: "wire", points: [[0, 0], [9, 0]]});
    p.rules = {list: [{id: "r", gap: 1}]}; d.outside = 1;
    const now = () => json(p).replace(/"outside":\d+/, ""), mark = () => { const m = U.mark(p, {}); bytes.set(m, now()); return m; };
    const arrive = (kind, tip, go) => {
      const here = mark(), got = (go(here), now());
      if (careful || known.has(tip) || tip === first) { assert.ok(got === bytes.get(tip), kind + " after " + count[kind]); count[kind]++; }
      bytes.set(tip, got); known.add(tip).add(here);
    };
    const say = hint => { J.wrote(hint, p); count.said++; };
    const undo = () => arrive("undo", history.at(-1), here => U.jump(history, future, here, -1));
    const redo = () => { const reached = now(); if (rnd(2)) follow(); arrive("redo", future.at(-1), here => { bytes.set(here, reached); U.jump(history, future, here, 1); }); };
    const follow = () => { say(write(p)); count.followed++; };
    U.mark(p, {}); U.prime();
    let first;
    for (let k = 0; k < 30; k++) {
      const before = mark(), hints = Array.from({length: 1 + rnd(3)}, () => write(p)), last = hints.at(-1);
      const how = pick(careful ? ["right", "said"] : ["right", "short", "wrong", "empty", "absent", "said"]);
      first ??= before;
      if (how === "said") say(last);
      const hint = {right: hints, said: hints.slice(0, -1), short: hints.slice(0, -1), wrong: [{fields: ["title"]}], empty: []}[how];
      U.checkpoint(history, future, before, "e"); (rnd(2) ? J.record : J.recordLater)(p, hint);
      if (!rnd(3)) { const late = write(p); if (careful) say(late); }   // a listener that changes something behind the edit
      if (!rnd(16)) {   // a release, or one read from disk
        const read = rnd(2) ? (d.outside++, {doc: d, fields: ["outside"]}) : undefined;
        U.seal(history, future, read); first = undefined; count.release++; continue;
      }
      if (!rnd(3)) {
        undo(); if (history.length && rnd(2)) undo();
        while (future.length && rnd(2)) redo();
        if (k < 29 && !rnd(3)) follow();
      }
      if (!rnd(8)) { U.reconcile(p, () => { d.outside++; }, {doc: d}); count.outside++; }
      const branch = !rnd(8) && pick(U.branches().length ? U.branches() : [null]);
      if (branch) { const tip = pick(branch.trees); arrive("branch", tip, here => U.adopt(history, future, here, tip)); }
    }
    const outside = d.outside;
    while (history.length) undo();
    while (future.length) redo();
    assert.equal(d.outside, outside, "a change made outside is no step's"); assert.equal(U.stats().mismatch, 0);
    return J.stats().missed;
  }
  for (let s = 1; s <= 90; s++) { seed = s * 7919; count.missed += sequence(false) > 0; }
  assert.ok(count.missed > 80 && count.undo > 400 && count.redo > 1500 && count.branch > 100 && count.outside > 100 && count.release > 80 && count.followed > 500, "the sequences held undeclared changes and went every way: " + json(count));
  // What the writer says where it writes it is as good as its caller's declaration: nothing is left to find.
  globalThis.ATRIUM_UNDO_VERIFY = "throw"; const said = count.said;
  for (let s = 1; s <= 30; s++) { seed = s * 104729; assert.equal(sequence(true), 0); }
  assert.ok(count.said - said > 300, "writers spoke for their callers " + (count.said - said) + " times");
});

// What a writer several commands share changes beyond its caller's own objects, it declares itself: here the caller
// declares only what it changed with its own hands. The writers are the calls of wrote() in the app's sources: a run must
// reach each of them, and with that one call silenced verification must refuse a run that reaches it, which shows the
// writer went beyond its caller.
test("shared writers declare what they change, in random sequences", () => {
  const paths = require("../support/app-source-paths.cjs"), declared = new Map();
  for (const [name, path] of paths.inventoryFrom()) {
    if (!name.endsWith(".js") || name.endsWith("worker-source.js")) continue;   // (those are bundles of the other files)
    const n = require("node:fs").readFileSync(paths.appFile(path), "utf8").match(/\.wrote(\?\.)?\(/g)?.length;
    if (n) declared.set(name, n);
  }
  for (const m of ["placement", "signals", "component-classes", "rules", "more-rules", "project-rules", "pcb-pours", "polygon-pour", "pcb-draw", "teardrops", "pcb-edit", "wire-edit", "edit-selection", "rooms", "component-match", "channels", "library-panel", "footprint-wizard", "dynamic-symbol"]) require(paths.appFile(m + ".js"));
  const E = WaffleBoardEdit, D = WafflePCBDraw, R = WaffleProjectRules, S = WaffleSchObjects, C = WaffleSchChannels, P = WafflePolygonPour, T = WaffleTeardrops;
  // Each call by its place in the stack (JavaScriptCore's shell names the function alone), with the runs that reached it.
  const calls = new Map(); let running = null, silenced = null;
  const listening = Object.create(J, {wrote: {value(hint, project) {
    const at = Error().stack.match(/[\w-]+\.js:\d+|^(?!value)\w+@/m)[0];
    if (running) calls.set(at, (calls.get(at) || new Set()).add(running));
    if (at !== silenced) J.wrote(hint, project);
  }}});
  function start() {
    U.reset();
    const p = WaffleParts.example(), [s, b] = ["schematic", "pcb"].map(kind => p.documents.find(d => d.kind === kind)), parts = b.items.filter(i => i.kind === "part");
    const defs = () => new Map(p.library.map(d => [d.id, d])), rule = R.book(p).list.find(r => r.type === "clearance");
    parts.forEach((part, k) => b.items.push({...D.dimensionItem("linear", [[part.x + 1, part.y], [0, 0]], {dir: "h", offset: 5, refs: [{id: part.id, local: Waffle.rotate([1, 0], -(part.angle || 0))}, null]}), id: "dim" + k}));
    const cut = {id: "cut", kind: "track", net: "CUT", layer: "Bottom", width: .3, points: [[4, 4], [10, 4]]}; b.items.push(cut);
    b.items.push({...P.make([[1, 1], [20, 1], [20, 20], [1, 20]], {net: "GND", layer: "Bottom", name: "P1"}), id: "pour"});
    const other = Waffle.clone(b); other.id = "other"; p.documents.push(other);
    other.drcWaivers = [{id: "w1", key: "k", check: "layout.clearance", holds: "until-changed", objects: [], geometry: {}, note: "", created: "2026-01-01", title: "", ruleId: rule.id, rule: rule.name}];
    C.applyPlan(p, s, C.buildPlan(p, s, defs(), s.items.map(i => i.id), {count: 3}));
    const child = Waffle.sheet("schematic", "Child"); p.documents.push(child);
    const symbol = {...S.make("sheetsymbol", [508, 508], {name: "U_Child", sheet: child.id}), id: "symbol", entries: [{id: "e", name: "IN", side: "right", offset: 5.08, io: "input"}]}; s.items.push(symbol);
    const at = [symbol.x + symbol.w, symbol.y + 5.08]; s.items.push({id: "wire", kind: "wire", points: [at, [at[0] + 25.4, at[1]]]});
    // Far from the rest: a footprint with a teardrop on its pad and a mirrored copy on the bottom side, and tracks that own a tuning pattern each.
    const land = {id: "land", name: "Land", footprint: {name: "Land", pads: [{number: "1", x: 0, y: 0, w: 1.6, h: 1.6, shape: "round"}], shapes: []}}, tail = {id: "tail", kind: "track", points: [[205, 205], [215, 205]], width: .2, layer: "Top", net: "TD"};
    p.library.push(land); b.items.push(...[205, 235].map(x => ({id: "land" + x, kind: "part", def: "land", ref: "L" + x, value: "", x, y: 205, angle: 0, pinNets: {1: "TD"}})), tail);
    E.transform(b, p, ["land235"], {mirror: true}); T.apply(b, T.plan(b, defs(), {style: "straight", length: 120, width: 80, clearance: false, scope: "selection", selection: ["tail"]}));
    const tuned = Array.from({length: 30}, (_, k) => ({id: "tuned" + k, kind: "track", points: [[200, 220 + k], [210, 220 + k]], width: .2, layer: "Top", net: "TUNE" + k}));
    b.items.push(...tuned); b.lengthTuning = {meanders: tuned.map(t => ({id: "m" + t.id, source: {trackId: t.id}}))};
    const plug = WaffleDynamicSymbol.place(p, child, [50.8, 50.8]);
    const pick = l => l[rnd(l.length)], master = s.items.find(i => i.kind === "part" && s.channelGroups[0].channels[0].members && Object.values(s.channelGroups[0].channels[0].members).includes(i.id));
    const writers = {
      transform() { const part = pick(parts); E.place(b, p, [{id: part.id, to: pick([{side: part.layer === "Bottom" ? "Top" : "Bottom"}, {angle: (part.angle || 0) + 90}])}]); return [part]; },
      dimensions() { const part = pick(parts); part.x += 1 + rnd(3); E.settle(b, p, defs(), {touched: [part]}); return [part]; },
      rules() { R.edit(p, book => { const set = Waffle.clone(R.forBoard(p, b, book)); set.list.find(r => r.type === "clearance").gap += .01; R.setBoard(book, p, b, set); }); return {fields: ["rules"]}; },
      pour() { cut.points[1][1] += .5; P.apply(b, defs(), {project: p}); return {doc: b, items: [cut], fields: ["pcbDrawing"]}; },
      shelve() { const pour = b.items.find(i => i.id === "pour"); pour.shelved = !pour.shelved; if (!pour.shelved) P.apply(b, defs(), {project: p}); E.settle(b, p, defs(), {touched: [pour]}); return [pour]; },
      symbol() { S.resizeBox(s, defs(), symbol, "w", symbol.w + 2.54 * (1 + rnd(3))); return {doc: s, items: [symbol]}; },
      channels() { C.prepareSettle(s); master.value = "v" + rnd(1e6); C.settle(p, s, defs()); return {doc: s, items: [master]}; },
      settle() { const pad = land.footprint.pads[0]; pad.x = pad.x < 0 ? .5 : -.5; const {teardrops, mirrors} = E.settle(b, p); assert.deepEqual([teardrops.length, mirrors.length], [1, 1]); return {library: [land]}; },
      tuning() { const track = tuned.pop(); Waffle.takeItems(b, new Set([track.id])); Waffle.pruneOrphanMeanders(b, [track.id]); return [track]; },
      dynamic() { const dyn = plug.def.dynamic, y = plug.part.y + dyn.body[1] + 2.54 * (1 + dyn.pins.length), x = plug.part.x + dyn.body[2], wire = {id: "w" + dyn.pins.length, kind: "wire", points: [[x, y], [x + 25.4, y]]}; child.items.push(wire); WaffleDynamicSymbol.settle(p, child); return {doc: child, items: [wire]}; }
    };
    const history = [], future = []; U.mark(p, {}); U.prime();
    return {p, history, future, writers, run(name) {
      const before = U.mark(p, {}); running = name; let hint = writers[name](); running = null; if (Array.isArray(hint)) hint = {doc: b, items: hint};
      U.checkpoint(history, future, before, name); J.record(p, hint);
    }};
  }
  globalThis.WaffleJournal = listening;
  try {
    const kinds = Object.keys(start().writers);
    for (let round = 1; round <= 6; round++) {
      seed = round * 7919;
      const t = start(), states = [json(t.p)];
      for (let k = 0; k < 32; k++) { t.run(k < kinds.length ? kinds[k] : kinds[rnd(kinds.length)]); states.push(json(t.p)); }
      assert.equal(J.stats().missed, 0);
      while (t.history.length) { U.jump(t.history, t.future, U.mark(t.p, {}), -1); assert.ok(json(t.p) === states[t.history.length], "undo to step " + t.history.length); }
      while (t.future.length) { U.jump(t.history, t.future, U.mark(t.p, {}), 1); assert.ok(json(t.p) === states[t.history.length], "redo to step " + t.history.length); }
    }
    if (process.versions?.v8) for (const [name, n] of declared) assert.ok([...calls.keys()].filter(at => at.startsWith(name + ":")).length >= n, name + " declares in " + n + " places: each needs a run here that reaches it");
    for (const [at, runs] of [...calls]) {
      silenced = at;
      let missed = false;
      try { for (const name of runs) { seed = 5; const t = start(); for (let k = 0; k < 6; k++) t.run(name); } }
      catch (e) { if (/did not report/.test(e.message)) missed = true; else throw e; }
      if (!missed) {
        const prevVerify = globalThis.ATRIUM_UNDO_VERIFY; globalThis.ATRIUM_UNDO_VERIFY = false;
        try {
          for (const name of runs) {
            seed = 5; const t = start(), b0 = t.p.documents.find(d => d.kind === "pcb");
            const before = U.mark(t.p, {}); running = name; let hint = t.writers[name](); running = null;
            if (Array.isArray(hint)) hint = {doc: b0, items: hint};
            J.recordLater(t.p, hint);
            const during = J.outer();
            J.record(t.p, hint);
            if (J.outer() !== during) missed = true;
            U.checkpoint(t.history, t.future, before, name);
          }
        } finally { globalThis.ATRIUM_UNDO_VERIFY = prevVerify; }
      }
      assert.ok(missed, at + ": goes beyond its caller");
    }
  } finally { globalThis.WaffleJournal = J; }
});

test("a named object put in place of one the edit does not name is still recorded", () => {
  // A whole document named after the edit ({doc, items: doc.items}) holds the new objects and not the
  // ones they replaced; so does an edit that names what it added and forgets what it took out.
  const make = () => { const p = Waffle.project("Board", WaffleParts.catalogue), d = p.documents.find(x => x.kind === "pcb"); for (let i = 0; i < 6; i++) d.items.push({id: "v" + i, kind: "via", x: i, y: 0}); return [p, d]; };
  const cases = [
    ["one replaced in place", d => { d.items[2] = {id: "n2", kind: "via", x: 99, y: 0}; }, d => ({doc: d, items: d.items, fields: true})],
    ["one replaced under its id", d => { d.items[2] = {...d.items[2], x: 99}; }, d => ({doc: d, items: d.items, fields: true})],
    ["one taken out, one appended", d => { d.items.splice(1, 1); d.items.push({id: "n", kind: "via", x: 7, y: 7}); }, d => ({doc: d, items: d.items, fields: true})],
    ["one put in the middle for another", d => { d.items.splice(1, 1, {id: "m", kind: "via", x: 5, y: 5}); }, d => ({doc: d, items: [d.items[1]]})],
    ["every object replaced", d => { d.items = d.items.map(i => ({...i, x: i.x + 1})); }, d => ({doc: d, items: d.items, fields: true})],
    // Objects that leave without being named (a repour drops the tracks an importer derived from a pour) beside named ones that come.
    ["two taken out, one named appended", d => { d.items.splice(1, 2); d.items.push({id: "n", kind: "via", x: 7, y: 7}); }, d => ({doc: d, items: [d.items.at(-1)]})],
    ["one taken out, two named appended", d => { d.items.splice(4, 1); d.items.push({id: "n", kind: "via", x: 7, y: 7}, {id: "o", kind: "via", x: 8, y: 8}); }, d => ({doc: d, items: d.items.slice(-2)})],
    ["the last taken out, one named appended, one named changed", d => { d.items.pop(); d.items[0].x = 40; d.items.push({id: "n", kind: "via", x: 7, y: 7}); }, d => ({doc: d, items: [d.items[0], d.items.at(-1)]})]];
  // The declared record alone must get it right (verification off), and the comparison that follows it finds nothing more (on).
  try {
    for (const verify of [false, "throw"]) for (const [name, change, hint] of cases) {
      globalThis.ATRIUM_UNDO_VERIFY = verify;
      const [p, d] = make(), E = editor(p), before = json(p);
      E.edit(() => change(d), hint(d));
      const after = json(p);
      E.go(-1); assert.equal(json(E.project), before, name + ": undo");
      E.go(1); assert.equal(json(E.project), after, name + ": redo");
    }
  } finally { globalThis.ATRIUM_UNDO_VERIFY = "throw"; }
});

test("a container changed in place and then removed or replaced in the same edit comes back as it was", () => {
  // Undo puts the old container object back; what the edit did to it before letting it go must be
  // undone too. Containers of the project, of a document, and documents in the project's list.
  const make = () => { const p = Waffle.project("Board", WaffleParts.catalogue), d = p.documents.find(x => x.kind === "pcb");
    p.ruleSets = {sets: [{name: "a"}, {name: "b"}], active: "a"}; d.layerSets = {saved: [{name: "x", layers: ["Top"]}]};
    d.items.push({id: "v", kind: "via", x: 1, y: 1}); return [p, d]; };
  const cases = [
    ["a project container emptied, then removed", (p, d) => { p.ruleSets.sets.length = 0; p.ruleSets.active = null; delete p.ruleSets; }, () => [{fields: ["ruleSets"]}]],
    ["a project container changed, then replaced", (p, d) => { p.ruleSets.sets.pop(); p.ruleSets = {sets: []}; }, () => [{fields: ["ruleSets"]}]],
    ["a nested container changed, then its owner removed", (p, d) => { p.ruleSets.sets[0].name = "z"; delete p.ruleSets; }, () => [{fields: ["ruleSets"]}]],
    ["a document's container changed, then removed", (p, d) => { d.layerSets.saved[0].layers.push("Bottom"); delete d.layerSets; }, (p, d) => [{doc: d, items: [], fields: ["layerSets"]}]],
    ["a document changed, then taken out of the project", (p, d) => { d.name = "Renamed"; d.items[0].x = 5; p.documents.splice(p.documents.indexOf(d), 1); }, () => undefined],
    ["the same, declared", (p, d) => { d.name = "Renamed"; d.items.at(-1).x = 5; p.documents.splice(p.documents.indexOf(d), 1); }, (p, d) => [{doc: d, items: [d.items.at(-1)], fields: ["name"]}, {fields: ["documents"]}]]];
  try {
    for (const verify of [false, "throw"]) for (const [name, change, hint] of cases) {
      globalThis.ATRIUM_UNDO_VERIFY = verify;
      const [p, d] = make(), E = editor(p), before = json(p);
      E.edit(() => change(p, d), hint(p, d));
      const after = json(p);
      E.go(-1); assert.equal(json(E.project), before, name + ": undo");
      E.go(1); assert.equal(json(E.project), after, name + ": redo");
      E.go(-1); assert.equal(json(E.project), before, name + ": undo again");
    }
  } finally { globalThis.ATRIUM_UNDO_VERIFY = "throw"; }
});

test("what an edit changes outside its items is recorded when it is declared, and only then", () => {
  const p = Waffle.project("Board", WaffleParts.catalogue), d = p.documents.find(x => x.kind === "pcb");
  d.items.push({id: "a", kind: "via", x: 1, y: 1});
  d.pcbDrawing = {pours: [{polygon: "g", net: "GND", layer: "Top", bounds: [0, 0, 5, 5], count: 1, data: "A".repeat(200)}]};
  d.notes = [{text: "one"}]; p.tags = {list: [{t: 0}]};
  const E = editor(p), via = d.items.at(-1), undone = fn => { const before = json(p); fn(); E.go(-1); assert.equal(json(E.project), before); };
  // Declared: a field of the document, one inside its drawing, a field of the project.
  undone(() => E.edit(() => { d.notes[0].text = "two"; }, {doc: d, fields: ["notes"]}));
  undone(() => E.edit(() => { d.pcbDrawing.pours[0].count = 7; via.x = 2; }, {doc: d, items: [via], fields: ["pcbDrawing.pours"]}));
  undone(() => E.edit(() => { p.tags.list[0].t = 5; }, {fields: ["tags"]}));
  assert.equal(J.stats().missed, 0);
  // Not declared: each is caught by verification.
  assert.throws(() => E.edit(() => { d.notes[0].text = "three"; via.x = 3; }, {doc: d, items: [via]}), /did not report/);
  assert.throws(() => E.edit(() => { d.pcbDrawing.pours[0].count = 8; via.x = 4; }, {doc: d, items: [via]}), /did not report/);
  assert.throws(() => E.edit(() => { p.tags.list[0].t = 6; }, {doc: d, fields: ["notes"]}), /did not report/);
  const other = Waffle.project("Other", WaffleParts.catalogue).documents.find(x => x.kind === "pcb");
  other.id = "other-board"; other.items.push({id: "z", kind: "via", x: 0, y: 0}); p.documents.push(other);
  E.edit(() => {}, undefined);   // the new document, by a full comparison
  assert.throws(() => E.edit(() => { other.items[0].x = 4; via.x = 9; }, {doc: d, items: [via]}), /did not report/, "a document the edit does not name");
  // Seen without being declared, at no cost per object: a replaced list, a list that grew, a new key, a plain value.
  const seen = J.stats().missed;
  undone(() => E.edit(() => { d.notes = [{text: "new list"}]; via.x += 1; }, {doc: d, items: [via]}));
  undone(() => E.edit(() => { d.notes.push({text: "more"}); via.x += 1; }, {doc: d, items: [via]}));
  undone(() => E.edit(() => { d.title = "T"; d.grid = 0.5; via.x += 1; }, {doc: d, items: [via]}));
  undone(() => E.edit(() => { d.pcbDrawing = {pours: []}; via.x += 1; }, {doc: d, items: [via]}));
  undone(() => E.edit(() => { p.name = "Renamed"; via.x += 1; }, {doc: d, items: [via]}));
  assert.equal(J.stats().missed, seen);
  // A hint that names nothing says only that no item's content changed: everything else is compared.
  undone(() => E.edit(() => { d.notes[0].text = "four"; d.pcbDrawing.pours[0].count = 9; p.tags.list[0].t = 7; }, {doc: d, items: []}));
  undone(() => E.edit(() => { d.notes[0].text = "five"; other.notes = [{text: "elsewhere"}]; d.items[0] = {...d.items[0], id: "swapped"}; }, []));
  assert.equal(J.stats().missed, seen);
  assert.throws(() => E.edit(() => { via.x += 1; }, {doc: d, items: []}), /did not report/, "but an item's content is not");
  // An item that left without being named, in the same edit as one that was added and named: the
  // list no longer ends where the declaration says, so it is compared in full.
  globalThis.ATRIUM_UNDO_VERIFY = false;
  d.items.push({id: "last", kind: "via", x: 7, y: 7});
  E.edit(() => {}, undefined);
  const fresh = {id: "fresh", kind: "via", x: 8, y: 8};
  undone(() => E.edit(() => { d.items.pop(); d.items.push(fresh); }, {doc: d, items: [fresh]}));
  globalThis.ATRIUM_UNDO_VERIFY = "throw";
});

test("a library of 3,000 definitions: a record that names one definition costs that definition", () => {
  const p = Waffle.project("Board", WaffleParts.catalogue), base = p.library[0];
  for (let i = 0; i < 3000; i++) p.library.push({...JSON.parse(JSON.stringify(base)), id: "big" + i, note: "x".repeat(400)});
  const E = editor(p), time = (fn, hint) => { const t = clock(); E.edit(fn, hint); return clock() - t; };
  globalThis.ATRIUM_UNDO_VERIFY = false;
  try {
    const L = p.library, med = a => a.sort((x, y) => x - y)[a.length >> 1], one = [], all = [];
    for (let r = 0; r < 9; r++) {
      const def = L[1 + r * 300];
      one.push(time(() => { def.note = "one" + r; }, {library: [def]}));
      all.push(time(() => { def.note = "all" + r; }, {library: true}));
    }
    console.log("3k library: record naming one definition " + med(one).toFixed(3) + " ms, the whole library " + med(all).toFixed(3) + " ms");
    assert.ok(med(one) * 20 < med(all), "naming one definition is not a pass over the library");
    // The store's counters: a record that names one definition compares that one and not the library.
    const was = J.stats();
    E.edit(() => { L[7].note = "counted"; }, {library: [L[7]]});
    let now = J.stats();
    assert.equal(now.library - was.library, 0, "a named definition: no comparison of the whole library");
    assert.equal(now.defs - was.defs, 1, "a named definition: one definition compared");
    E.edit(() => { L[8].note = "counted"; }, {library: true});
    const whole = J.stats();
    assert.equal(whole.library - now.library, 1, "the library as a whole: counted");
    assert.equal(whole.defs - now.defs, L.length, "the library as a whole: every definition compared");
    now = whole;
    E.edit(() => { L[9].note = "counted"; }, {library: [L[9].id]});
    assert.equal(J.stats().library - now.library, 0, "a definition named by id: no comparison of the whole library");
  } finally { globalThis.ATRIUM_UNDO_VERIFY = "throw"; }
});

// Random library edits, each naming the definitions it changes, on a small library and on one of
// thousands (lists of 512 and more are indexed differently): every declared record is verified against
// a full comparison, and undo, redo and jumps reproduce every state's bytes.
for (const [name, size, steps] of [["small library", 0, 160], ["library of 2,400 definitions", 2400, 160]]) test(name + ": random edits that name definitions reproduce every state's bytes", () => {
  const p = Waffle.project("Board", WaffleParts.catalogue), base = p.library[0];
  for (let i = 0; i < size; i++) p.library.push({...JSON.parse(JSON.stringify(base)), id: "many" + i, note: "n" + i});
  seed = 31 + size;
  const E = editor(p), d = p.documents.find(x => x.kind === "pcb"), states = [json(p)], was = J.stats();
  for (let s = 0; s < steps; s++) {
    libraryEdit(E, d, null);
    states.length = E.history.length + 1; states[E.history.length] = json(E.project);
  }
  const st = J.stats();
  assert.equal(st.missed - was.missed, 0, name + ": every definition the edits changed was named");
  assert.equal(st.library - was.library, 0, name + ": no record compared the whole library");
  assert.ok(st.defs - was.defs < steps * 4, name + ": " + (st.defs - was.defs) + " definitions compared in " + steps + " records");
  const last = json(E.project), n = E.history.length;
  while (E.go(-1)) assert.equal(json(E.project), states[E.history.length], name + ": undo to step " + E.history.length);
  assert.equal(json(E.project), states[0], name + ": undo all the way back gives the original bytes");
  while (E.go(1)) assert.equal(json(E.project), states[E.history.length], name + ": redo to step " + E.history.length);
  assert.equal(json(E.project), last, name + ": redo all the way gives the final bytes");
  for (let j = 0; j < 20; j++) { const to = rnd(n + 1); if (to - E.history.length) E.go(to - E.history.length); assert.equal(json(E.project), states[to], name + ": jump to step " + to); }
  assert.equal(U.stats().mismatch, 0);
});

// reconcile (a disk load that installs definitions without an undo step) with the definitions it
// installs named: what it records is what reconcile with the whole library records, and a full
// comparison afterwards finds nothing left.
for (const size of [0, 1500]) test("reconcile naming the definitions it installs, " + (size ? "a library of " + size : "a small library"), () => {
  const make = () => {
    const p = Waffle.project("Board", WaffleParts.catalogue), base = p.library[0];
    for (let i = 0; i < size; i++) p.library.push({...JSON.parse(JSON.stringify(base)), id: "disk" + i});
    return p;
  };
  seed = 77 + size;
  const plan = [];
  for (let r = 0; r < 24; r++) plan.push([rnd(4), rnd(1e6), rnd(1e6)]);
  const run = named => {
    const p = make(), L = p.library, E = editor(p), outcomes = [];
    E.edit(() => { L[0].note = "first"; }, {library: [L[0]]});
    for (const [c, a, b] of plan) {
      const j = a % L.length, id = "load" + b, def = {...L[b % L.length], id}, ids = [c === 1 || c === 2 ? id : L[j].id];
      // A stub replaced by its full definition, a definition put in its place in the list, one appended, one updated in place.
      const fn = c === 0 ? () => { L[j] = {...L[j], full: true}; } : c === 1 ? () => { L.splice(j, 0, def); } :
        c === 2 ? () => { L.push(def); } : () => { L[j].loaded = b; };
      const before = U.stats().records;
      U.reconcile(p, fn, {library: named ? ids : true});
      outcomes.push(U.stats().records - before);
      J.touch(p); const checked = U.stats().records; J.sync(p);
      assert.equal(U.stats().records, checked, "nothing is left for a full comparison after reconcile (" + (named ? "named" : "whole") + ", case " + c + ")");
    }
    return {json: json(p.library), outcomes};
  };
  const named = run(true), whole = run(false);
  assert.equal(named.json, whole.json);
  assert.deepEqual(named.outcomes, whole.outcomes, "the same records as with the whole library");
});

// The parts placed with given definitions, from the item projections (partsOf), against a pass over every
// document, after random declared edits, undos, redos and jumps on a sheet and a board of thousands of
// objects and on small ones. Inside an edit (nothing recorded yet) the answer is the project as the edit
// began, the parts the edit moved away from the definitions it names in `left` included.
for (const size of [12, 3000]) test("parts by definition: the projections answer as a pass over the documents does (" + size + " objects)", () => {
  seed = 77 + size;
  const defs = Array.from({length: 9}, (_, i) => "def" + i);
  const make = (k, d) => k % 3 ? {id: d + "-" + k, kind: "part", def: defs[k % defs.length], ref: "R" + k, x: k, y: 0} : {id: d + "-" + k, kind: "via", x: k, y: 1};
  const p = {name: "Parts", library: defs.map(id => ({id, name: id})), documents: [
    {id: "s", kind: "schematic", name: "Sheet", items: Array.from({length: size}, (_, k) => make(k, "s"))},
    {id: "b", kind: "pcb", name: "Board", items: Array.from({length: size}, (_, k) => make(k, "b"))}]};
  const E = editor(p);
  const scan = ids => { const want = new Set(ids), out = []; for (const d of p.documents) for (const i of d.items) if (i.kind === "part" && want.has(i.def)) out.push(d.id + ":" + i.id); return out; };
  // (Asked whether any part uses them, it gives one of those parts, or none.)
  const read = (ids, left) => {
    const r = J.partsOf(p, ids, left), one = J.partsOf(p, ids, left, true); assert.ok(r && one, "the journal answers");
    const all = r.map(([d, i]) => d.id + ":" + i.id), some = one.map(([d, i]) => d.id + ":" + i.id);
    assert.ok(some.length === Math.min(1, all.length) && (!all.length || all.includes(some[0])), "any part: " + some + " of " + all.length);
    return all;
  };
  const pick = () => { const n = 1 + rnd(3), out = new Set(); while (out.size < n) out.add(defs[rnd(defs.length)]); return [...out]; };
  let nid = 0;
  for (let s = 0; s < 220; s++) {
    const d = p.documents[rnd(2)], items = d.items, it = items[rnd(items.length)], c = rnd(9);
    if (c < 3 && it?.kind === "part") E.edit(() => { it.def = defs[rnd(defs.length)]; }, {doc: d, items: [it]});
    else if (c === 3) { const n = make(1 + 3 * rnd(100), d.id + "n" + (++nid)); E.edit(() => { items.splice(rnd(items.length + 1), 0, n); }, {doc: d, items: [n]}); }
    else if (c === 4 && it && items.length > 4) E.edit(() => { items.splice(items.indexOf(it), 1); }, {doc: d, items: [it]});
    else if (c === 5 && it) { const n = {...it, def: defs[rnd(defs.length)], kind: rnd(2) ? "part" : "via"}; E.edit(() => { items[items.indexOf(it)] = n; }, {doc: d, items: [it, n]}); }
    else if (c === 6 && it?.kind === "via") E.edit(() => { it.kind = "part"; it.def = defs[rnd(defs.length)]; }, {doc: d, items: [it]});
    else if (c === 7 && E.history.length) E.go(-1 - rnd(Math.min(3, E.history.length)));
    else if (c === 8 && E.future.length) E.go(1 + rnd(Math.min(2, E.future.length)));
    const ids = pick();
    assert.deepEqual(read(ids), scan(ids), "step " + s + ": parts of " + ids);
    // Inside an edit: parts moved from one definition to another, then asked for with the one they left.
    if (s % 11 === 0) {
      const from = defs[rnd(defs.length)], to = defs[rnd(defs.length)], hint = [];
      E.edit(() => {
        for (const doc of p.documents) {
          const moved = [];
          for (const i of doc.items) if (i.kind === "part" && i.def === from && rnd(2)) { i.def = to; moved.push(i); }
          // and one part of each taken out
          for (const def of [from, to]) { const k = doc.items.findIndex(i => i.kind === "part" && i.def === def); if (k >= 0) moved.push(...doc.items.splice(k, 1)); }
          hint.push({doc, items: moved});
        }
        assert.deepEqual(read([to], [from]), scan([to]), "step " + s + ": inside the edit, parts moved to " + to);
        assert.deepEqual(read([from], [from]), scan([from]), "step " + s + ": inside the edit, parts left with " + from);
      }, hint);
    }
  }
  // Not answered while a change is not recorded.
  p.documents[0].items[0].def = "def1"; J.touch(p);
  assert.equal(J.partsOf(p, ["def1"]), null);
  J.sync();
  assert.deepEqual(read(["def1"]), scan(["def1"]));
  assert.equal(J.stats().missed, 0);
});

// A declared reorder ({doc, items, order: true}, {library: [...], order: true}): the named objects are put in
// the places they held among them, in another order. Recorded from the declaration (no comparison of the
// list, let alone the project), verified in full after each record, and undo, redo and jumps reproduce
// every state's bytes; on lists of thousands and small ones. A reorder that moved an object it did not
// name is caught.
for (const size of [12, 3000]) test("a declared reorder is recorded from what it names (" + size + " objects)", () => {
  seed = 501 + size;
  const p = {name: "Order", library: Array.from({length: size}, (_, k) => ({id: "d" + k, name: "D" + k})),
    documents: [{id: "b", kind: "pcb", name: "Board", items: Array.from({length: size}, (_, k) => ({id: "i" + k, kind: "via", x: k, y: 0}))}]};
  const E = editor(p), d = p.documents[0], states = [json(p)];
  // Permutes k places of the list: returns the objects that moved.
  const shuffle = (list, k) => {
    const at = new Set(); while (at.size < Math.min(k, list.length)) at.add(rnd(list.length));
    const places = [...at].sort((a, b) => a - b), objs = places.map(i => list[i]);
    for (let i = objs.length - 1; i > 0; i--) { const j = rnd(i + 1); [objs[i], objs[j]] = [objs[j], objs[i]]; }
    const moved = [];
    places.forEach((i, j) => { if (list[i] !== objs[j]) moved.push(objs[j]); list[i] = objs[j]; });
    return moved;
  };
  for (let s = 0; s < 60; s++) {
    const before = J.stats(), c = rnd(4);
    if (c === 0) { const moved = []; E.edit(() => moved.push(...shuffle(d.items, 2 + rnd(6))), [{doc: d, items: moved, order: true}]); }
    else if (c === 1) { const moved = []; E.edit(() => moved.push(...shuffle(p.library, 2 + rnd(6))), [{library: moved, order: true}]); }
    else if (c === 2) { const it = d.items[rnd(d.items.length)], moved = [it]; E.edit(() => { moved.push(...shuffle(d.items, 3)); it.x += 1; }, [{doc: d, items: moved, order: true}]); }
    else { const n = {id: "n" + s, kind: "via", x: -s, y: 1}, moved = [n]; E.edit(() => { moved.push(...shuffle(d.items, 3)); d.items.splice(rnd(d.items.length), 0, n); }, [{doc: d, items: moved, order: true}]); }
    const after = J.stats();
    assert.equal(after.full - before.full, 0, "step " + s + ": recorded from its declaration");
    assert.equal(after.missed - before.missed, 0, "step " + s + ": nothing it did not name");
    if (c < 3) assert.equal(after.told - before.told, after.structure - before.structure, "step " + s + ": the reorder is read from what it names");
    states.length = E.history.length + 1; states[E.history.length] = json(p);
  }
  const n = E.history.length;
  while (E.go(-1)) assert.equal(json(p), states[E.history.length], "undo to step " + E.history.length);
  while (E.go(1)) assert.equal(json(p), states[E.history.length], "redo to step " + E.history.length);
  for (let j = 0; j < 12; j++) { const to = rnd(n + 1); if (to - E.history.length) E.go(to - E.history.length); assert.equal(json(p), states[to], "jump to step " + to); }
  // A reorder that also moved objects it did not name (two of them swapped elsewhere in the list).
  const [a, b, c, e] = [d.items[1], d.items[3], d.items[5], d.items[7]];
  assert.throws(() => E.edit(() => { d.items[1] = b; d.items[3] = a; d.items[5] = e; d.items[7] = c; }, [{doc: d, items: [a, b], order: true}]), /did not report/);
  // One that put an object it did not name in a named one's place is compared as a list, and recorded.
  const [f, g, k] = [d.items[2], d.items[4], d.items[6]], was = J.stats();
  E.edit(() => { d.items[2] = g; d.items[4] = k; d.items[6] = f; }, [{doc: d, items: [f, g], order: true}]);
  assert.equal(J.stats().missed, was.missed);
  assert.deepEqual([d.items[2], d.items[4], d.items[6]], [g, k, f]);
  E.go(-1); assert.deepEqual([d.items[2], d.items[4], d.items[6]], [f, g, k]);
  assert.equal(U.stats().mismatch, 0);
});

test("the hash kept from edit to edit follows order and plain containers", () => {
  const p = Waffle.project("Board", WaffleParts.catalogue), d = p.documents.find(x => x.kind === "pcb");
  d.items.push({id: "a", kind: "via", x: 1, y: 1}, {id: "b", kind: "via", x: 2, y: 2}, {id: "c", kind: "via", x: 3, y: 3});
  d.flags = {x: 1, y: "two"};   // a container of plain values only
  const E = editor(p), same = label => assert.equal(J.hash(), J.hash(true), label);
  const first = J.hash(), n = d.items.length;
  // The same elements in another order hash differently.
  E.edit(() => { const [a, b] = d.items.splice(n - 3, 2); d.items.splice(n - 3, 0, b, a); }, {doc: d, items: [d.items[n - 3], d.items[n - 2]]});
  assert.notEqual(J.hash(), first, "two elements swapped"); same("after a swap");
  E.go(-1); assert.equal(J.hash(), first, "and back"); same("after undoing the swap");
  // A key of a plain container.
  E.edit(() => { d.flags.x = 2; }, {doc: d, fields: ["flags"]});
  assert.notEqual(J.hash(), first); same("after a plain container's key changed");
  E.go(-1); assert.equal(J.hash(), first); same("after undoing it");
  E.edit(() => { delete d.flags.y; d.flags.z = 3; }, {doc: d, fields: ["flags"]}); same("after keys came and went");
  E.go(-1); assert.equal(J.hash(), first);
});

test("the hash check detects a restored state that differs", () => {
  const p = Waffle.project("Board", WaffleParts.catalogue), d = p.documents.find(x => x.kind === "pcb");
  d.items.push({id: "a", kind: "via", x: 1, y: 1});
  const E = editor(p);
  E.edit(() => { d.items[0].x = 2; }, {doc: d, items: [d.items[0]]});
  E.history[0].hash += 1;   // as if the log had lost a record
  assert.throws(() => E.go(-1), /differs from the saved state/);
  assert.equal(U.stats().mismatch, 1);
});

test("25.6k board: a hinted record is O(changed), the full comparison is not", () => {
  const p = Waffle.project("Dense", WaffleParts.catalogue), old = p.documents.find(x => x.kind === "pcb");
  const {d} = makeWaffleBenchmarkBoard(); p.documents = p.documents.map(x => x === old ? d : x);
  globalThis.ATRIUM_UNDO_VERIFY = false;
  const E = editor(p), parts = d.items.filter(i => i.kind === "part"), full = [], hint = [], undo = [];
  const med = a => a.slice().sort((x, y) => x - y)[a.length >> 1];
  for (let k = 0; k < 20; k++) {
    const it = parts[k * 13];
    for (const mode of ["full", "hint"]) {
      const before = U.mark(p, {}); it.x += 0.5;
      U.checkpoint(E.history, E.future, before, "move");
      const t = clock(); J.record(p, mode === "hint" ? {doc: d, items: [it]} : undefined); (mode === "hint" ? hint : full).push(clock() - t);
    }
    const t = clock(); E.go(-1); undo.push(clock() - t);
  }
  assert.equal(U.stats().mismatch, 0); assert.ok(U.stats().verified >= 20);
  console.log("25.6k board: record full " + med(full).toFixed(3) + " ms, hinted " + med(hint).toFixed(3) + " ms, undo with hash check " + med(undo).toFixed(3) + " ms");
  assert.ok(med(hint) < 1, "hinted record " + med(hint));
  assert.ok(med(hint) * 10 < med(full), "hinted " + med(hint) + " vs full " + med(full));
  // What a declared edit makes the store serialise does not depend on the board: counted, not timed.
  const real = JSON.stringify, counted = fn => { let n = 0, chars = 0; JSON.stringify = function (...a) { const s = real.apply(JSON, a); n++; chars += s?.length || 0; return s; }; try { fn(); } finally { JSON.stringify = real; } return {n, chars}; };
  const step = (change, hint) => { const before = U.mark(p, {}); change(); U.checkpoint(E.history, E.future, before, "x"); const structure = J.stats().structure, told = J.stats().told; const c = counted(() => J.record(p, hint)); return {...c, compared: J.stats().structure - structure - (J.stats().told - told)}; };
  // Beside the one pour an edit names, the drawing holds a long value it does not name.
  d.pcbDrawing = {pours: [{polygon: "g", net: "GND", layer: "Top", bounds: [0, 0, 5, 5], count: 1, data: "A".repeat(200)}], annotations: {note: "N".repeat(50000)}};
  J.touch(p); J.sync();
  const vias = d.items.filter(i => i.kind === "via"), added = {id: "added", kind: "via", x: 1, y: 1, net: "N1"}, also = {id: "also", kind: "via", x: 2, y: 2, net: "N1"};
  const cases = {
    "move one": step(() => { vias[5].x += 1; }, {doc: d, items: [vias[5]]}),
    "move fifty": step(() => { for (const v of vias.slice(100, 150)) v.x += 1; }, {doc: d, items: vias.slice(100, 150)}),
    "add at the end": step(() => { d.items.push(added); }, {doc: d, items: [added]}),
    "remove from the middle": step(() => { d.items.splice(d.items.indexOf(vias[900]), 1); }, {doc: d, items: [vias[900]]}),
    "remove one and add one": step(() => { d.items.splice(d.items.indexOf(vias[40]), 1); d.items.push(also); }, {doc: d, items: [vias[40], also]}),
    "move after those": step(() => { vias[2000].x += 1; vias[10].x += 1; }, {doc: d, items: [vias[2000], vias[10]]}),
    "a named field inside the drawing": step(() => { d.pcbDrawing.pours[0].count = 2; }, {doc: d, fields: ["pcbDrawing.pours"]})};
  console.log("values serialised by a declared record on " + d.items.length + " objects: " + Object.entries(cases).map(([k, c]) => k + " " + c.n).join(", "));
  for (const [k, c] of Object.entries(cases)) {
    // The named items, and the plain values of the project and of the one document the edit names.
    assert.ok(c.n <= (k === "move fifty" ? 50 : 2) + 10, k + ": " + c.n + " values serialised");
    assert.ok(c.chars < (k === "move fifty" ? 20000 : 2000), k + ": " + c.chars + " characters serialised");
    assert.equal(c.compared, 0, k + ": the list's structure was not compared element by element");
  }
  while (E.go(-1)) { /* back to the start: every restored state's hash is checked */ }
  assert.equal(U.stats().mismatch, 0);
  globalThis.ATRIUM_UNDO_VERIFY = "throw";
});

console.log(passed + " undo touched-set tests passed");
