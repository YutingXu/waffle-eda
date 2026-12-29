"use strict";
// Undo store (app/kernel/transactions/undo-store.js): per-object deltas with undo and redo applied in place.
// Exact round trips over every kind of change (in-place edits, inserts, deletes, reorders, key
// order, documents, project replacement), randomised edit/undo/redo sequences checked against
// whole-project snapshots, object identity kept, derived changes, multi-step jumps, branches,
// labels, entries from before the store loaded, the byte budget, and the cost on the 25.6k board.
// Runs under Node and JavaScriptCore (scripts/test-jsc.sh undo-store).
const assert = require("node:assert/strict");
let budgetMB = 64;
require("../../app/kernel/trace/kernel-host.js");
globalThis.WafflePref = {get: (k, d) => k === "history.undoBudgetMB" ? budgetMB : d};
globalThis.WaffleKernelHost.provide("prefs", globalThis.WafflePref);
require(globalThis.UNDO_STORE_PATH || "../../app/kernel/transactions/undo-store.js");
const U = WaffleUndoStore, J = WaffleJournal;
const json = x => JSON.stringify(x);
const clock = () => globalThis.performance?.now?.() ?? Date.now();

function board(n = 2000) {
  const items = [];
  for (let i = 0; i < n; i++) items.push(i % 5 ? {id: "t" + i, kind: "track", layer: "Top", width: .2, net: "N" + (i % 40), points: [[i, 0], [i + 1, 1]]}
    : {id: "p" + i, kind: "part", def: "r", x: i, y: 2, angle: 0, ref: "R" + i, value: "10 kΩ", note: undefined});
  return {format: "atrium", version: 8, name: "Test", library: Array.from({length: 20}, (_, i) => ({id: "d" + i, name: "Def " + i, pins: [{n: 1}, {n: 2}]})),
    documents: [{id: "s1", kind: "schematic", name: "Sheet", items: [{id: "w1", kind: "wire", points: [[0, 0], [1, 0]]}], outline: [[0, 0], [1, 1]]},
      {id: "b1", kind: "pcb", name: "Board", grid: .25, items, outline: [[0, 0], [10, 0], [10, 10]],
        pcbDrawing: {annotations: {}, pours: [{polygon: "g1", net: "GND", layer: "Top", bounds: [0, 0, 5, 5], count: 1, data: "A".repeat(40000)},
          {polygon: "g2", net: "VCC", layer: "Bottom", bounds: [0, 0, 5, 5], count: 1, data: "B".repeat(400)}]}}],
    extra: {deep: {deeper: [1, 2, {x: null}]}}, layers: ["Top", "Top", "Bottom"], fn() {}, gone: undefined};
}
// A tiny editor over the store, the way editor.js uses it (its marks carry the live file session and imports).
const SESSION = {}, IMPORTS = {};
function editor(project) {
  U.reset();
  const history = [], future = [];
  const snap = () => U.mark(project, {current: "b1", fileSession: SESSION, imports: IMPORTS});
  return {history, future, get project() { return project; }, set project(p) { project = p; J.touch(p); },
    edit(fn, label) { const before = snap(); const r = fn(project); if (r) project = r; U.checkpoint(history, future, before, label); J.touch(project); },
    derive(fn) { fn(project); J.touch(project); },
    // The touch that follows a restore records nothing; with verification on, the sync compares the
    // whole project with what the replay left and throws on any difference.
    go(n, tip) { const here = snap(), t = tip ? U.adopt(history, future, here, tip) : U.jump(history, future, here, n); if (!t) return null; project = J.root(); J.touch(project, undefined, true); J.sync(); return t; }};
}
const B = p => p.documents.find(d => d.id === "b1"), I = p => B(p).items;

// The frozen revisions' chunks are outside the history (revision-store.js): undo and redo move the revisions that name them,
// the store keeps every chunk, and the journal holds no copy of it.
{
  U.reset();
  const project = {name: "Drafts", documents: [{id: "s", kind: "schematic", name: "Sheet", items: []}], revisions: [], revisionStore: {}};
  const history = [], future = [];
  const step = fn => { const before = U.mark(project); fn(); U.checkpoint(history, future, before); J.touch(project); };
  step(() => { project.revisionStore["a".repeat(32)] = "v" + "x".repeat(200000); project.revisions.push({id: "r1", letter: "A", status: "draft", root: "a".repeat(32)}); });
  step(() => { project.revisionStore["b".repeat(32)] = "v1"; project.revisions = [...project.revisions, {id: "r2", letter: "B", status: "draft", root: "b".repeat(32)}]; });
  assert.ok(U.stats().bytes < 100000 && U.stats().shadow < 100000, "the journal keeps no copy of the chunks (" + JSON.stringify(U.stats()) + ")");
  assert.ok(U.jump(history, future, U.mark(project), -2));
  assert.deepEqual(project.revisions, [], "undo takes the revisions back");
  assert.deepEqual(Object.keys(project.revisionStore).length, 2, "and leaves the chunks, which are named by their content");
  assert.ok(U.jump(history, future, U.mark(project), 2));
  assert.deepEqual(project.revisions.map(r => r.letter), ["A", "B"], "redo brings them back, their chunks still there");
}

{
  U.reset();
  const part={id:"p",kind:"part",ref:"R1",value:"1k"}, project={name:"History",
    documents:[{id:"s",kind:"schematic",name:"Sheet",items:[part]}]};
  const history=[],future=[];
  function edit(value){
    const before=U.mark(project);
    part.value=value;
    U.checkpoint(history,future,before);
    J.touch(project);
  }
  edit("5k");
  assert.ok(U.jump(history,future,U.mark(project),-1));
  assert.equal(part.value,"1k");
  edit("3k");
  edit("9k");
  assert.ok(U.jump(history,future,U.mark(project),-1));
  assert.equal(part.value,"3k");
  assert.ok(U.jump(history,future,U.mark(project),1));
  assert.equal(part.value,"9k");
  U.reset();
}
// Folder reads before the first authored action do not allocate an Undo shadow or change footprint geometry.
{
  const p = board(32), e = editor(p), original = p.documents[1].items[0], version = J.libraryVersion();
  const child = {id:"external",kind:"schematic",name:"Added sheet",items:[]};
  U.reconcile(p, () => p.documents.push(child), {structureChanged:true});
  assert.equal(U.stats().shadow, 0);
  assert.equal(J.libraryVersion(), version);
  assert.equal(J.root(), p);
  const value = original.value;
  e.edit(() => { original.value = "10k"; }, "Change part");
  const prior = J.libraryVersion(), other = {id:"second",kind:"schematic",name:"Second",items:[]};
  U.reconcile(p, () => p.documents.push(other), {structureChanged:true});
  assert.equal(J.libraryVersion(), prior);
  e.go(-1);
  assert.equal(original.value, value);
  assert.equal(p.documents.at(-1), other);
  e.go(1);
  assert.equal(original.value, "10k");
  assert.equal(p.documents.at(-2), child);
  U.reset();
  const beforeLibrary = J.libraryVersion();
  U.reconcile(p, () => p.library.push({id:"d-new",name:"Loaded definition"}), {library:true});
  assert.ok(J.libraryVersion() > beforeLibrary);
  assert.equal(U.stats().shadow, 0);
  U.reset();
}

// The first visible cursor of a verified folder covers its first authored move.
{
  const p = board(16), d = B(p), item = d.items[5], history = [], future = [], x = item.x;
  U.reset(p);
  const shown = J.recordedChanges(d, null).seq, version = J.libraryVersion();
  assert.equal(U.stats().shadow, 0, "opening a verified folder remains lazy");
  const before = U.mark(p, {current:d.id});
  item.x += 1;
  U.checkpoint(history, future, before, "Move part");
  J.record(p, {doc:d, items:[item]});
  const edited = J.recordedChanges(d, shown);
  assert.deepEqual([...edited.ids], [item.id]);
  assert.equal(edited.items.get(item.id), item);
  assert.equal(J.libraryVersion(), version);
  assert.ok(U.jump(history, future, U.mark(p), -1));
  assert.equal(item.x, x);
  assert.ok(U.jump(history, future, U.mark(p), 1));
  assert.equal(item.x, x + 1);

  U.reset(p);
  const unreported = J.recordedChanges(d, null).seq;
  item.x += 1;
  J.touch(p);
  J.sync(p);
  assert.equal(J.recordedChanges(d, unreported).ids, null, "an unknown first change invalidates the earlier raster");

  U.reset(p);
  const oldDefinition = J.recordedChanges(d, null).seq, oldVersion = J.libraryVersion();
  U.reconcile(p, () => { p.library[0].footprint = {name:"Replacement"}; }, {library:true});
  U.mark(p);
  assert.equal(J.recordedChanges(d, oldDefinition).ids, null, "disk hydration invalidates the old footprint cursor");
  assert.ok(J.libraryVersion() > oldVersion);

  U.reset(p);
  const oldOwner = J.recordedChanges(d, null).seq;
  U.mark(board(16));
  assert.equal(J.recordedChanges(d, oldOwner).ids, null, "a different project cannot reuse the verified cursor");
  U.reset();
}

// ---- every kind of change round-trips exactly ---------------------------------------------------
// With verification on: after every undo and redo the live project is what the store's shadow holds.
globalThis.ATRIUM_UNDO_VERIFY = "throw";
{
  const e = editor(board()), states = [json(e.project)];
  const steps = [
    p => { I(p)[5].x += 1; },                                            // in place
    p => { I(p)[7].points = I(p)[7].points.map(q => [q[0] + 1, q[1]]); }, // nested replaced
    p => { I(p)[8].points[0][0] = 99; },                                  // nested in place
    p => { I(p).push({id: "new1", kind: "via", x: 1, y: 1}); },          // insert at end
    p => { I(p).splice(3, 0, {id: "new2", kind: "via", x: 2, y: 2}); },  // insert in the middle
    p => { B(p).items = I(p).filter(i => !/^t1\d$/.test(i.id)); },       // delete scattered (new array)
    p => { const it = I(p); [it[0], it[1]] = [it[1], it[0]]; },          // reorder
    p => { I(p)[11].locked = true; },                                     // key added
    p => { delete I(p)[12].net; },                                        // key removed (order restored on undo)
    p => { I(p)[13] = {...I(p)[13], width: 3}; },                         // element replaced
    p => { B(p).outline = [[0, 0], [20, 0], [20, 20]]; },                 // doc leaf
    p => { B(p).pcbDrawing.pours[0] = {...B(p).pcbDrawing.pours[0], data: "C".repeat(30000)}; },
    p => { B(p).pcbDrawing = {...B(p).pcbDrawing, extraKey: 1}; },        // container replaced
    p => { delete B(p).grid; },                                           // doc key removed
    p => { B(p).rules = {clearance: .2}; },                               // doc key added (container)
    p => { p.name = "Renamed"; p.layers.push("Top"); },
    p => { p.documents.push({id: "s2", kind: "schematic", name: "Power", items: []}); },
    p => { p.documents = p.documents.filter(d => d.id !== "s1"); },
    p => { p.library[3].name = "Changed"; p.library.splice(0, 1); },
    p => { p.extra.deep.deeper[2].x = 4; },
    p => { const q = JSON.parse(JSON.stringify(p)); q.name = "Opened"; return q; }, // project replaced (Open)
    p => { I(p)[0].x = -1; },
  ];
  for (const f of steps) { e.edit(f); states.push(json(e.project)); }
  for (let k = steps.length - 1; k >= 0; k--) { e.go(-1); assert.equal(json(e.project), states[k], "undo to state " + k); }
  for (let k = 1; k <= steps.length; k++) { e.go(1); assert.equal(json(e.project), states[k], "redo to state " + k); }
  e.go(-9); assert.equal(json(e.project), states[steps.length - 9]);
  e.go(4); assert.equal(json(e.project), states[steps.length - 5]);
  e.go(-100); assert.equal(json(e.project), states[0], "a jump past the start stops at the oldest state");
  e.go(100); assert.equal(json(e.project), states[steps.length]);
  assert.ok(J.stats().restored > 40, "every restore was compared: " + J.stats().restored);
  assert.equal(J.stats().missed, 0);
}
// ---- key order: keys taken out and put back in another order --------------------------------------
// An edit that deletes a container's keys and adds them again (a design replaced by a stored one keeps
// its project object) changes their order with no key coming or going. Undo and redo put the order back
// with the values, whether the edit is compared in full or declared, and the record costs the keys and
// not what they hold. Verification on: after each restore the project is what the shadow holds.
globalThis.ATRIUM_UNDO_VERIFY = "throw";
for (const declared of [false, true]) {
  let seed = declared ? 5 : 3;
  const rnd = k => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % k; };
  const e = editor(board(declared ? 3000 : 40)), p = e.project, d = B(p), states = [json(p)];
  U.mark(p);
  const reorder = (o, change) => {
    const keys = Object.keys(o).filter(k => o[k] !== undefined && typeof o[k] !== "function"), vals = {};
    for (const k of keys) { vals[k] = o[k]; delete o[k]; }
    for (let i = keys.length - 1; i > 0; i--) { const j = rnd(i + 1); [keys[i], keys[j]] = [keys[j], keys[i]]; }
    for (const k of keys) o[k] = vals[k];
    if (change) change(o);
  };
  for (let s = 0; s < 30; s++) {
    const c = rnd(4), before = J.stats(), shadow = U.stats().bytes;
    const edit = (fn, hint) => { const m = U.mark(p, {current: "b1"}); fn(); U.checkpoint(e.history, e.future, m); if (declared) J.record(p, hint); else { J.touch(p); J.sync(); } };
    if (c === 0) edit(() => reorder(p), [{fields: ["name"]}]);
    else if (c === 1) edit(() => reorder(p, o => { o.name = "Rev " + s; }), [{fields: ["name"]}]);
    else if (c === 2) edit(() => reorder(d, o => { o.grid = .1 * (1 + rnd(5)); }), [{doc: d, items: [], fields: ["grid"]}]);
    else edit(() => reorder(d.pcbDrawing), [{doc: d, items: [], fields: ["pcbDrawing"]}]);
    assert.ok(U.stats().bytes - shadow < 4096, "step " + s + ": a key order costs its keys: " + (U.stats().bytes - shadow));
    if (declared) assert.equal(J.stats().full, before.full, "step " + s + ": declared");
    states.length = e.history.length + 1; states[e.history.length] = json(p);
  }
  const n = e.history.length;
  while (e.go(-1)) assert.equal(json(p), states[e.history.length], "undo to step " + e.history.length + " restores the key order");
  while (e.go(1)) assert.equal(json(p), states[e.history.length], "redo to step " + e.history.length);
  for (let j = 0; j < 10; j++) { const to = rnd(n + 1); if (to - e.history.length) e.go(to - e.history.length); assert.equal(json(p), states[to], "jump to step " + to); }
  assert.equal(J.stats().missed, 0);
  assert.equal(U.stats().mismatch, 0);
  // Undoing a key order serialises nothing (the containers it reorders are not compared again).
  if (declared) {
    globalThis.ATRIUM_UNDO_VERIFY = undefined;
    const m = U.mark(p, {current: "b1"});
    reorder(p); U.checkpoint(e.history, e.future, m); J.record(p, [{fields: ["name"]}]);
    e.go(-1); e.go(1);   // the first undo after an edit compares the project once
    const stringify = JSON.stringify, parse = JSON.parse;
    let calls = 0;
    JSON.stringify = (...a) => { calls++; return stringify(...a); }; JSON.parse = (...a) => { calls++; return parse(...a); };
    try { U.jump(e.history, e.future, U.mark(p, {current: "b1"}), -1); } finally { JSON.stringify = stringify; JSON.parse = parse; }
    assert.ok(calls < 8, "undo of a key order: " + calls + " values read");
    globalThis.ATRIUM_UNDO_VERIFY = "throw";
  }
}
globalThis.ATRIUM_UNDO_VERIFY = undefined;
// ---- identity: undo patches in place ---------------------------------------------------------------
{
  const e = editor(board());
  const items = I(e.project), keep = items[999], edited = items[5], doc = B(e.project);
  e.edit(p => { I(p)[5].x += 3; });
  e.go(-1);
  assert.equal(I(e.project), items, "the item list keeps its identity");
  assert.equal(I(e.project)[999], keep, "an untouched object keeps its identity");
  assert.equal(I(e.project)[5], edited, "the edited object is patched in place");
  assert.equal(B(e.project), doc);
  e.go(1); assert.equal(I(e.project)[5], edited); assert.equal(edited.x, 8);
}
// ---- randomised sequences against whole-project snapshots ---------------------------------------
{
  let seed = 11;
  const rnd = k => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % k; };
  const e = editor(board(300));
  const line = [json(e.project)];   // states of the current line, index = history length
  let at = 0, nid = 0;
  const ops = [
    p => { const it = I(p); it[rnd(it.length)].x = rnd(100); },
    p => { const it = I(p); const o = it[rnd(it.length)]; o.points = [[rnd(9), rnd(9)]]; },
    p => { I(p).splice(rnd(I(p).length + 1), 0, {id: "r" + (++nid), kind: "via", x: rnd(50), y: 0}); },
    p => { const it = I(p); if (it.length > 5) it.splice(rnd(it.length), 1 + rnd(3)); },
    p => { B(p).items = I(p).filter(() => rnd(40)); },
    p => { const it = I(p), a = rnd(it.length), b = rnd(it.length); [it[a], it[b]] = [it[b], it[a]]; },
    p => { const o = I(p)[rnd(I(p).length)]; if (o.tag) delete o.tag; else o.tag = "t" + rnd(9); },
    p => { p.name = "n" + rnd(99); },
    p => { B(p).outline.push([rnd(9), rnd(9)]); },
    p => { p.documents[0].items.push({id: "w" + (++nid), kind: "wire", points: [[0, 0], [1, rnd(5)]]}); },
  ];
  for (let n = 0; n < 600; n++) {
    const c = rnd(10);
    if (c < 6) { e.edit(ops[rnd(ops.length)]); line.length = at + 1; line.push(json(e.project)); at++; }
    else if (c < 8) { const k = 1 + rnd(3); if (e.go(-k)) at = Math.max(0, at - k); }
    else if (c < 9) { const k = 1 + rnd(2); if (e.go(k)) at = Math.min(line.length - 1, at + k); }
    else { e.derive(p => { B(p).pcbDrawing.pours[1].count = rnd(9); }); line[at] = json(e.project); }
    assert.equal(json(e.project), line[at], "step " + n);
  }
  assert.equal(J.stats().missed, 0, "no restore left the project other than the shadow");
}
globalThis.ATRIUM_UNDO_VERIFY = undefined;
// ---- the first undo after an edit compares the project once; after it undo and redo compare nothing but what they put back
{
  const e = editor(board(3000)), d = B(e.project), item = I(e.project)[7];
  e.edit(() => { item.x += 1; });
  e.edit(() => { I(e.project).splice(40, 3); });
  J.sync();
  const first = J.stats().full;
  e.go(-1); e.go(1);
  const s0 = J.stats();
  assert.equal(s0.full - first, 1, "the first undo compares what no edit declared");
  e.go(-1); e.go(-1); e.go(1); e.go(1); J.sync();
  const s1 = J.stats();
  assert.equal(s1.full - s0.full, 0, "no comparison of the whole project after an undo or redo");
  assert.equal(s1.restored - s0.restored, 0, "nor a verification, with verification off");
  // What the editor changes after a restore it declares: the units it keeps across undo.
  U.jump(e.history, e.future, U.mark(e.project), -1);
  e.project.units = "mil"; J.touch(e.project, {fields: ["units"]}, true); J.sync();
  assert.equal(J.stats().full - s0.full, 0);
  const kept = json(e.project);
  e.edit(() => { item.y = 99; }); e.go(-1);
  assert.equal(json(e.project), kept, "the declared change after a restore is recorded");
  assert.equal(d.items[7], item);
}
// The revision record and the releases are not part of the design: texts that show the record are read again, as after a
// parameter's edit, and what is worked out of the objects, the library and the project stays.
{
  const e = editor(board(40)), d = B(e.project), seen = () => { const {parameters, ...rest} = J.documentVersions(d, e.project); return [parameters, JSON.stringify(rest), J.libraryVersion()]; };
  e.edit(() => { d.items[0].x += 1; }); J.sync();
  for (const change of [p => { p.revision = {letter: "A", status: "draft"}; }, p => { p.revision.status = "released"; }, p => { p.revisions = [{id: "a"}]; }, p => { p.revisions.push({id: "b"}); p.releases = [{id: "r", packages: []}]; }]) {
    const [parameters, rest, library] = seen();
    e.edit(() => change(e.project)); J.sync();
    const [now, others, sameLibrary] = seen();
    assert.ok(now > parameters); assert.equal(sameLibrary, library); assert.equal(others.replace(/"outer":\d+/, ""), rest.replace(/"outer":\d+/, ""));
  }
}
// With verification on, a change made after a restore and not declared is caught by the next sync.
{
  globalThis.ATRIUM_UNDO_VERIFY = "throw";
  try {
    const e = editor(board(200)), item = I(e.project)[3];
    e.edit(() => { item.x += 1; });
    e.go(-1);
    const here = U.mark(e.project);
    U.jump(e.history, e.future, here, 1);
    item.width = 7;   // after the restore, and not declared
    J.touch(e.project, undefined, true);
    assert.throws(() => J.sync(), /after an undo or redo/);
    assert.equal(J.stats().missed, 1);
    // A declared one passes.
    U.jump(e.history, e.future, U.mark(e.project), -1);
    e.project.units = "mm"; J.touch(e.project, {fields: ["units"]}, true); J.sync();
    assert.equal(J.stats().missed, 1);
  } finally { globalThis.ATRIUM_UNDO_VERIFY = undefined; }
}
// A container that an edit replaced, changed by code that still held it while it was out, comes back as the same
// object with what the state held. The same for a document put back into the list, and for the project put back
// after an Open.
for (const big of [false, true]) {
  globalThis.ATRIUM_UNDO_VERIFY = "throw";
  try {
    const e = editor(board(big ? 3000 : 40)), d = B(e.project), drawing = d.pcbDrawing, sheet = e.project.documents[0], wire = sheet.items[0], first = e.project;
    const s0 = json(e.project);
    e.edit(() => { d.pcbDrawing = {...drawing, extraKey: 1}; }); J.sync();
    delete drawing.annotations; drawing.annotations = {late: true}; drawing.late = 1;   // the old drawing, changed while out
    e.go(-1);
    assert.equal(d.pcbDrawing, drawing, "the same object back");
    assert.equal(json(e.project), s0, "with what it held");
    e.edit(() => { I(e.project)[1].x = 5; }); e.go(-1);
    assert.equal(json(e.project), s0, "a later undo returns to it");
    e.edit(() => { e.project.documents = e.project.documents.filter(x => x !== sheet); }); J.sync();
    sheet.items.push({id: "late", kind: "wire", points: [[0, 0], [2, 2]]}); wire.points[1][0] = 9;
    sheet.name = "Renamed while out";
    e.go(-1);
    assert.equal(e.project.documents[0], sheet); assert.equal(sheet.items[0], wire);
    assert.equal(json(e.project), s0, "the document as it was");
    e.go(1); e.go(-1);
    assert.equal(json(e.project), s0, "redo then undo");
    e.edit(() => { const q = JSON.parse(json(e.project)); q.name = "Opened"; return q; }); J.sync();
    first.name = "Changed after the Open"; I(first)[1].x = -1;
    e.go(-1);
    assert.equal(e.project, first);
    assert.equal(json(e.project), s0, "the project as it was");
    assert.equal(J.stats().missed, 0, "the verification after each restore found nothing");
  } finally { globalThis.ATRIUM_UNDO_VERIFY = undefined; }
}
// A container replaced by a copy of itself ({...old, size}) shares its lists and objects with that copy. What later
// steps, Undo and Redo write into the one is not in the other: a switch to a branch, a Redo and an Undo bring back
// what each state held, and a kept state reads as it was.
{
  const e = editor(board(20)), d = B(e.project), region = data => [{polygon: "g", data}];
  const pours = data => () => { d.pcbDrawing.pours = region(data); };
  const back = (step, state, what) => { step(); assert.equal(json(e.project), state, what); };
  const tip = () => e.go(0, U.branches().at(-1).trees.at(-1));
  // The board's drawing, replaced after its copper was poured; then other copper on another branch.
  e.edit(pours("first"));
  e.edit(() => { d.pcbDrawing = {...d.pcbDrawing, note: 1}; });
  const poured = json(e.project);
  e.go(-2); e.edit(pours("second"));
  back(tip, poured, "a branch switch brings back the copper of that branch");
  // A sheet's size changed, which copies its settings, then its title.
  const s = e.project.documents.find(x => x.kind === "schematic");
  e.edit(() => { s.sheet = {size: "A4", params: {Title: "First"}}; });
  const first = json(e.project);
  e.edit(() => { s.sheet = {...s.sheet, size: "A3"}; });
  const sized = json(e.project);
  e.edit(() => { s.sheet.params.Title = "Second"; });
  const titled = json(e.project);
  back(() => e.go(-1), sized, "Undo of the title");
  back(() => e.go(-1), first, "Undo of the size keeps the title the sheet had");
  back(() => e.go(2), titled, "Redo of both");
  // A whole document, whose objects the copy goes on using.
  e.edit(() => { const at = e.project.documents.indexOf(d); e.project.documents[at] = {...d, name: "Copy"}; });
  e.edit(() => { I(e.project)[1].x = 77; B(e.project).pcbDrawing.pours.push(...region("third")); });
  assert.equal(json(U.project(e.history.at(-2))), titled, "a kept state reads as it was");
  back(() => e.go(-2), titled, "Undo of a replaced document and an edit to it");
  // Its list changed, the document copied, and the list changed otherwise on another branch.
  const board1 = B(e.project), replace = () => { const p = e.project; p.documents[p.documents.indexOf(B(p))] = {...B(p), name: "Copy"}; };
  e.edit(() => { board1.items = board1.items.slice(2); }); e.edit(replace);
  const shorter = json(e.project);
  e.go(-2); e.edit(() => { board1.items = [...board1.items, {id: "more", kind: "track", points: []}]; });
  back(tip, shorter, "a branch switch brings back the list of that branch");
  // Its drawing's copper replaced before and after the copy, taken back at once.
  const start = json(e.project), pour = data => () => { B(e.project).pcbDrawing.pours = region(data); };
  e.edit(pour("before")); e.edit(replace); e.edit(pour("after"));
  const end = json(e.project);
  back(() => e.go(-3), start, "Undo across the copy");
  back(() => e.go(3), end, "Redo across the copy");
}
// The same when what is under the copied level is copied too and the next one shared, for a project copied whole, and
// for a container nothing can write to. A document that only moves keeps its list.
{
  const make = () => { const p = board(10); p.rules = {list: [], keys: {a: {width: 1}}}; p.documents[0].sheet = {size: "A4", params: {Title: "First"}}; B(p).pcbDrawing.annotations = {dims: [{id: "q", x: 1}]}; return p; };
  for (const [what, copy, write, prepare] of [
    ["annotations", p => { const d = B(p); d.pcbDrawing = {...d.pcbDrawing, annotations: {...d.pcbDrawing.annotations}, k: 1}; }, p => { B(p).pcbDrawing.annotations.dims[0].x = 9; }],
    ["rules", p => { p.rules = {...p.rules, keys: {...p.rules.keys, b: 1}}; }, p => { p.rules.keys.a.width = 9; }],
    ["the points of a copied list", p => { p.documents[1] = {...B(p), items: I(p).map(i => ({...i}))}; }, p => { I(p)[1].points[0][0] = 99; }],
    ["a project", p => ({...p, name: "Copy"}), p => { p.documents[0].sheet.params.Title = "Second"; }],
    ["a frozen sheet", p => { const s = p.documents[0]; s.sheet = {...s.sheet, size: "A3"}; }, p => { p.documents[0].sheet.params.Title = "Second"; }, p => { Object.freeze(p.documents[0].sheet); }]]) {
    const project = make(), e = editor(project);
    prepare?.(project);
    const states = [json(e.project)];
    for (const fn of [copy, write]) { e.edit(fn); states.push(json(e.project)); }
    assert.equal(json(U.project(e.history[0])), states[0], what + ": the kept state");
    let heard;
    const off = U.onAuthored((records, dir, live) => { heard = json(live); });
    e.go(-1); assert.equal(json(e.project), states[1], what + ": Undo");
    e.go(-1); assert.equal(json(e.project), states[0], what + ": Undo again");
    assert.equal(heard, states[0], what + ": what a listener reads");
    e.go(2); assert.equal(json(e.project), states[2], what + ": Redo");
    off();
  }
  const e = editor(make()), d = B(e.project), list = d.items;
  e.edit(p => { p.documents = [d, p.documents[0], {...d, id: "copy"}]; }); J.sync();
  assert.equal(d.items, list, "a document that moved keeps its list");
}
// A project that comes back keeps the frozen revisions' chunks, which the journal leaves out, and a field recorded as null.
{
  const p = board(5); p.revisionStore = {chunk: "v1"}; p.owner = null;
  const e = editor(p); J.sync(p);
  const before = json(p);
  e.edit(q => ({...q, name: "Copy"})); J.sync();
  assert.deepEqual(U.project(e.history[0]).revisionStore, {chunk: "v1"}, "a kept state of the project before has them");
  delete p.owner;
  e.go(-1);
  assert.equal(e.project, p, "the same project object");
  assert.deepEqual(p.revisionStore, {chunk: "v1"}, "the chunks stay");
  assert.equal(p.owner, null, "a field recorded as null comes back");
  assert.deepEqual(JSON.parse(json(p)), JSON.parse(before), "Undo of a project copy");
}
// A container that comes back and leaves again in one run over several steps stays as it is: it shares its objects with
// the one in place, which holds later values.
{
  const e = editor(board(10)), p = e.project, item = p.documents[0].items[0], first = json(p);
  const copy = name => () => { p.documents[0] = {...p.documents[0], name}; };
  e.edit(() => { copy("B")(); item.points[0][0] = 2; }); e.edit(copy("C"));
  const last = json(p);
  e.go(-2); assert.equal(json(p), first, "Undo over two copies of a document");
  e.go(2); assert.equal(json(p), last, "Redo over two copies of a document");
}
// What a kept state reads is not the history's own: Don't Save puts it into the project, where the next edit writes in it.
{
  const p = board(10); B(p).lengthTuning = {version: 1, targets: {"class:A": 10}, groups: []}; B(p).notesLayer = {id: "n", print: true};
  const e = editor(p), d = B(p), states = [json(p)], step = fn => { e.edit(fn); states.push(json(p)); };
  J.sync(p);
  const saved = U.savedMark(p), before = d.lengthTuning, layer = d.notesLayer;
  step(() => { d.lengthTuning = {...d.lengthTuning, groups: [{name: "G"}]}; d.notesLayer = {...d.notesLayer, print: false}; });
  step(() => { const was = {...U.savedView(saved).doc("b1")}; for (const k of Object.keys(d)) delete d[k]; Object.assign(d, was); });
  assert.equal(states[2], states[0], "Don't Save");
  assert.notEqual(d.lengthTuning, before); assert.notEqual(d.lengthTuning.targets, before.targets, "a copy, all the way down"); assert.notEqual(d.notesLayer, layer);
  step(() => { d.lengthTuning.targets["class:A"] = 20; });
  assert.equal(json(U.project(e.history[0])), states[0], "the kept state after the next edit");
  for (let i = 2; i >= 0; i--) { e.go(-1); assert.equal(json(p), states[i], "Undo to state " + i); }
}
// A refill after an Undo stays with the state undone from; the Redo states above it keep their own copper.
{
  const e = editor(board(20)), d = B(e.project), region = polygon => ({polygon, data: polygon});
  d.pcbDrawing.pours = [region("a"), region("b")]; J.record(e.project);
  e.edit(() => { I(e.project)[1].x = 50; });
  e.edit(() => { d.pcbDrawing.pours.splice(0, 1, region("a2")); });
  const top = json(e.project);
  e.go(-1);
  e.derive(() => { d.pcbDrawing.pours = [region("c")]; });
  const refilled = json(e.project);
  e.go(-1); e.go(1);
  assert.equal(json(e.project), refilled, "Redo of the refilled state");
  e.go(-1); e.go(2);
  assert.equal(json(e.project), top, "Redo of the state above it: both islands, one refilled");
}
// The same at the oldest state, when the refill lands before the next frame.
{
  const e = editor(board(20)), d = B(e.project), region = polygon => ({polygon, data: polygon});
  d.pcbDrawing.pours = [region("a"), region("b")]; J.record(e.project); U.prepareMark();
  const oldest = json(e.project);
  e.edit(() => { I(e.project)[1].x = 50; d.pcbDrawing.pours.splice(0, 1, region("a2")); });
  const top = json(e.project);
  e.go(-1); assert.equal(e.history.length, 0);
  e.derive(() => { d.pcbDrawing.pours = [region("b9")]; }); J.sync();
  U.prepareMark();
  e.go(1); assert.equal(json(e.project), top, "Redo from the oldest state after a refill");
  e.go(-1); assert.equal(json(e.project), oldest, "and Undo");
}
// A Redo state that takes a refill back first is measured again, with its copper.
{
  const e = editor(board(20)), d = B(e.project), size = "z".repeat(50000);
  e.edit(() => { I(e.project)[1].x = 50; }); e.edit(() => { I(e.project)[1].x = 60; });
  e.go(-1); U.stats();
  e.derive(() => { d.pcbDrawing = {pours: [{polygon: "g", data: size}]}; d.name = size; });
  e.go(-1);
  const kept = U.stats().history;
  assert.equal(U.copperBytes(), U.copperBytes(true), "the copper of the Redo states");
  for (const s of e.future) s.bytes = s.coppers = undefined;
  assert.equal(kept, U.stats().history, "the size of the Redo states");
}
// A replaced drawing whose copper goes before the next count, in a change that is then cancelled: the project holds that
// copper again, and the step counts none. (Counts wait for a frame with verification off.)
{
  const verify = process.env.ATRIUM_UNDO_VERIFY; delete process.env.ATRIUM_UNDO_VERIFY; globalThis.ATRIUM_UNDO_VERIFY = "";
  try {
    const e = editor(board(20)), d = B(e.project);
    d.pcbDrawing.pours = [{polygon: "g", data: "z".repeat(50000)}]; J.record(e.project); U.prepareMark();
    e.edit(() => { d.pcbDrawing = {...d.pcbDrawing, note: 1}; }); J.sync();
    const drag = U.mark(e.project);
    d.pcbDrawing.pours = []; J.touch(e.project); J.sync();
    assert.ok(U.copperBytes() >= 50000, "the copper that went");
    U.rollback(drag);
    assert.equal(U.copperBytes(), 0, "the copper that is back in the project");
  } finally { globalThis.ATRIUM_UNDO_VERIFY = undefined; if (verify !== undefined) process.env.ATRIUM_UNDO_VERIFY = verify; }
}
// ---- derived changes: they belong to the step before them; redo restores the saved state -------------
{
  const e = editor(board(100));
  e.edit(p => { I(p)[1].x = 50; });
  e.derive(p => { B(p).pcbDrawing.pours[0].count = 7; });
  const s1 = json(e.project);
  e.edit(p => { I(p)[2].x = 60; });
  const s2 = json(e.project);
  e.go(-1); assert.equal(json(e.project), s1, "undo keeps the derived change made before the edit");
  e.derive(p => { B(p).pcbDrawing.pours[0].count = 9; });
  e.go(1); assert.equal(json(e.project), s2, "redo restores the saved state");
}
// ---- failed edits and cancelled drags roll back without a step ------------------------------------------
{
  const e = editor(board(100));
  const s0 = json(e.project), before = U.mark(e.project, {});
  I(e.project)[3].width = 9; I(e.project).push({id: "x"}); J.touch(e.project);
  J.sync();
  const p = U.rollback(before);
  assert.equal(p, e.project); assert.equal(json(p), s0);
  assert.equal(e.history.length, 0);
}
// ---- branches ----------------------------------------------------------------------------------------
{
  const e = editor(board(200));
  e.edit(p => { p.name = "A"; }, "Rename A");
  e.edit(p => { p.name = "B"; });
  e.edit(p => { p.name = "C"; });
  e.go(-2);
  assert.equal(e.project.name, "A");
  e.edit(p => { p.name = "Z"; });
  assert.equal(e.future.length, 0, "an edit clears redo");
  const [br] = U.branches();
  assert.ok(br, "the replaced redo states are kept as a branch");
  assert.deepEqual(br.trees.map(t => U.project(t).name), ["B", "C"], "branch states, oldest first");
  assert.equal(U.project(br.fork).name, "A", "the fork point");
  assert.equal(e.project.name, "Z", "reading a branch leaves the live project as it was");
  const switched = e.go(0, br.trees.at(-1));
  assert.equal(e.project.name, "C", "switching restores the branch tip");
  assert.deepEqual([switched.fileSession, switched.imports], [SESSION, IMPORTS], "in the live file session, with its imports");
  assert.equal(U.current().label, "Switch to branch", "as one labelled step");
  e.go(-1); assert.equal(e.project.name, "Z", "undo returns to the other line");
  for (let k = 0; k < 12; k++) { e.go(-1); e.edit(p => { p.name = "x" + k; }); }
  assert.ok(U.branches().length <= U.limits.MAX_BRANCHES, "branches are bounded");
}
// ---- labels: explicit, the action that ran, and changes() --------------------------------------------
{
  const e = editor(board(50));
  U.action("annotate");
  e.edit(p => { p.name = "N"; });
  assert.equal(U.current().action, "annotate");
  e.edit(p => { p.name = "M"; }, "Rename project");
  assert.equal(U.current().label, "Rename project");
  e.go(-1); assert.equal(U.current().action, "annotate", "undo restores the step's label");
  e.go(1);
  e.edit(p => { I(p)[0].x += 1; I(p).push({id: "v9", kind: "via"}); B(p).items = I(p).filter(i => i.id !== "t2"); });
  const ch = U.changes(e.history.at(-1), U.live(1)).find(c => c.path === "items");
  assert.equal(ch.doc.id, "b1");
  assert.deepEqual([ch.added.map(i => i.id), ch.removed.map(i => i.id), ch.modified.map(m => m[1].id)], [["v9"], ["t2"], ["p0"]]);
  assert.equal(ch.modified[0][0].x + 1, ch.modified[0][1].x);
  e.go(-1);
  const back = U.changes(null, e.future.at(-1)).find(c => c.path === "items");
  assert.deepEqual(back.added.map(i => i.id), ["v9"], "a redo state names the same change");
}
// ---- entries made before the store loaded (whole-project JSON) -----------------------------------------
{
  U.reset();
  let project = board(300);
  const history = [], future = [], legacy = () => ({project: JSON.stringify(project), current: "b1", selected: null, ids: []});
  const states = [JSON.stringify(project)];
  for (let k = 0; k < 3; k++) { history.push(legacy()); I(project)[k].width = 1 + k; states.push(JSON.stringify(project)); }
  const before = legacy(); project.name = "after load"; states.push(JSON.stringify(project));
  U.checkpoint(history, future, before); J.touch(project); J.sync();
  assert.ok(history.every(t => t.pos != null), "legacy entries lifted");
  let here = U.mark(project, {}); U.jump(history, future, here, -4); project = J.root();
  assert.equal(JSON.stringify(project), states[0]);
  here = U.mark(project, {}); U.jump(history, future, here, 4); project = J.root();
  assert.equal(JSON.stringify(project), states[4]);
}
// ---- byte budget ---------------------------------------------------------------------------------
{
  budgetMB = 4;
  const e = editor(board(8000));
  for (let k = 0; k < 40; k++) e.edit(p => { for (const i of I(p)) if (i.kind === "track") i.width += .001; });
  const st = U.stats();
  assert.ok(st.history <= st.budget, "trimmed to the budget: " + st.history + " of " + st.budget);
  assert.ok(e.history.length > 1 && e.history.length < 40, "oldest steps dropped: " + e.history.length);
  budgetMB = 64;
}
// What the steps hold (the budget is for this): all the journal holds but its copy of the project.
const held = () => { const st = U.stats(); return st.bytes - st.shadow; };
// A project larger than the budget keeps its steps (#817), and the steps are still held to the budget.
const LIMIT = 4 * 1048576, NOTE = "n".repeat(1000);
const noted = n => { const p = board(n); for (const i of I(p)) i.note = NOTE + i.id; return p; };
{
  budgetMB = 4;
  const e = editor(noted(4000));
  for (let k = 1; k <= 30; k++) e.edit(p => { I(p)[k].width = k; });
  assert.ok(U.stats().shadow > LIMIT, "the copy alone is larger than the budget");
  assert.equal(e.history.length, 30, "every step is kept");
  assert.ok(held() < 100000, "small steps cost little: " + held());
  for (let k = 0; k < 6; k++) e.edit(p => { for (const i of I(p).slice(0, 1000)) i.note = NOTE + k + i.id; });
  assert.ok(held() <= LIMIT && e.history.length > 1 && e.history.length < 6, "large steps are held to it: " + e.history.length + ", " + held());
  assert.equal(U.stats().history, held(), "stats() gives what the budget limits");
}
// A document that only moves is held by the project, not by the step.
{
  const e = editor(noted(2500));
  e.edit(p => { p.name = "Before"; }); e.edit(p => { p.documents.reverse(); }); e.edit(p => { p.name = "After"; });
  assert.equal(e.history.length, 3, "moving a large board among the documents drops no step");
}
// The copy's size is that of a copy made now, whatever was edited, undone and redone.
const sameCopy = (e, what) => { J.sync(); const now = U.stats().shadow, other = U.create(); other.journal.record(e.project); assert.equal(now, other.stats().shadow, "the copy's size after " + what); other.dispose(); };
{
  const e = editor(board(200));
  J.sync(e.project);
  e.edit(p => { I(p).length = 50; }); sameCopy(e, "a delete");
  e.go(-1); sameCopy(e, "its undo"); e.go(1); sameCopy(e, "its redo");
  e.edit(p => { p.documents.pop(); }); e.go(-1); sameCopy(e, "a document's delete undone");
}
// A sheet counts with what it holds when it goes, not with what it held when the journal first saw it: sheets read late
// and then deleted are held by their steps alone.
{
  const p = board(10), late = Array.from({length: 20}, (_, n) => ({id: "late" + n, kind: "schematic", name: "Late " + n, items: []}));
  p.documents.push(...late);
  const e = editor(p);
  J.sync(p);
  for (const d of late) U.reconcile(p, () => { for (let i = 0; i < 1000; i++) d.items.push({id: d.id + "-" + i, kind: "text", text: NOTE}); }, {doc: d});
  for (const d of late) e.edit(q => { q.documents.splice(q.documents.indexOf(d), 1); });
  assert.ok(held() > 3e6 && held() <= LIMIT, "the deleted sheets count: " + held());
  assert.ok(e.history.length > 1 && e.history.length < 5, "and the oldest are let go: " + e.history.length);
}
// Poured copper held as text: a board, or its drawing, that a step took away counts with its copper, once, and only while
// the history alone holds it. (Held as runs: tests/pcb/pour-copper-proportional.cjs.)
{
  const SIZE = 1500000, copper = c => c.repeat(SIZE), pcb = (id, c) => ({id, kind: "pcb", name: id, items: [], pcbDrawing: {annotations: {}, pours: [{polygon: "g", data: copper(c)}]}});
  const counts = (n, what) => { J.sync(); const h = held(); assert.ok(h >= n * SIZE && h < n * SIZE + 20000, what + ": " + h + " for " + n + " of " + SIZE); };
  const open = () => { const e = editor({name: "P", library: [], documents: [pcb("a", "a"), pcb("b", "b"), {id: "s", kind: "schematic", items: []}]}); J.sync(e.project); return e; };
  budgetMB = 64;
  let e = open();
  e.edit(p => { p.documents.push(pcb("c", "c")); }); counts(0, "a board added is the project's");
  e.edit(p => { p.documents.pop(); }); counts(1, "added and deleted: two steps, one copper");
  e.go(-1); counts(0, "the delete undone"); e.go(-1); counts(1, "the addition undone: Redo holds it");
  e.go(1); counts(0, "redone"); e.go(1); counts(1, "and deleted again");
  e.go(-2); e.edit(p => { p.name = "Q"; }); assert.equal(U.branches().length, 1); counts(1, "kept by an alternate branch");
  e = open();
  e.edit(p => { p.documents[0] = {...p.documents[0], name: "A2"}; }); counts(0, "a board replaced that kept its copper");
  e.edit(p => { p.documents[0].pcbDrawing = {...p.documents[0].pcbDrawing, note: 1}; }); counts(0, "a drawing replaced that kept its copper");
  e.edit(p => { p.documents[0].pcbDrawing = {annotations: {}, pours: []}; }); counts(1, "a drawing replaced without it");
  e.edit(p => { delete p.documents[1].pcbDrawing.pours; }); counts(2, "a list of pours deleted");
  e.go(-4); counts(0, "all undone"); e.go(4); counts(2, "all redone");
  budgetMB = 4;
  e = open();
  for (let k = 0; k < 10; k++) { const b = pcb("n" + k, String(k)); e.edit(p => { p.documents.push(b); }); e.edit(p => { p.documents.pop(); }); }
  assert.ok(held() <= LIMIT && e.history.length > 1 && e.history.length < 8, "deleted boards are held to the budget: " + e.history.length + ", " + held());
  budgetMB = 64;
}
// ---- the 25.6k-object board: cost proportional to the edit ------------------------------------------
{
  const items = [];
  let id = 0;
  for (let row = 0; row < 160; row++) for (let col = 0; col < 160; col++) {
    const x = 2.3 * col, y = 1.72 * row, base = {id: "o" + (++id)};
    if ((row + col) % 12 === 0) items.push({...base, kind: "part", def: "std-r", x, y, angle: 0, ref: "R" + id, value: "10 kΩ"});
    else if ((row + col) % 12 < 3) items.push({...base, kind: "via", x, y, diameter: .6, drill: .3, layer: "Multi"});
    else items.push({...base, kind: "track", layer: "Top", width: .22, points: [[x, y], [x + .5, y - .5], [x + 2.15, y - .5]]});
  }
  const e = editor({format: "atrium", version: 8, name: "Dense", library: [], documents: [{id: "b1", kind: "pcb", name: "Dense", items}]});
  e.edit(() => {}); J.sync();
  const b0 = U.stats().bytes, full = json(e.project).length, rec = [], syncs = [], undos = [], redos = [];
  for (let k = 0; k < 20; k++) {
    let t = clock();
    const before = U.mark(e.project, {});
    const it = e.project.documents[0].items; it[k * 997].x += 1; it[k * 997 + 50].x += 1;
    U.checkpoint(e.history, e.future, before); J.touch(e.project);
    rec.push(clock() - t);
    t = clock(); J.sync(); syncs.push(clock() - t);
  }
  for (let k = 0; k < 10; k++) { const t = clock(); e.go(-1); undos.push(clock() - t); J.sync(); }
  for (let k = 0; k < 10; k++) { const t = clock(); e.go(1); redos.push(clock() - t); J.sync(); }
  const per = (U.stats().bytes - b0) / 20, med = a => a.sort((x, y) => x - y)[a.length >> 1];
  assert.ok(per < 4096, "a two-object step costs a few hundred bytes: " + Math.round(per));
  assert.ok(med(rec) < 1, "recording a step < 1 ms: " + med(rec).toFixed(3));
  assert.ok(med(undos) < 5 && med(redos) < 5, "undo / redo of a step < 5 ms: " + med(undos).toFixed(2) + " / " + med(redos).toFixed(2));
  console.log("25.6k board: " + (full / 1048576).toFixed(2) + " M chars; per step " + Math.round(per) + " B, record " + med(rec).toFixed(3) +
    " ms, idle sync " + med(syncs).toFixed(1) + " ms, undo " + med(undos).toFixed(2) + " ms, redo " + med(redos).toFixed(2) + " ms");
  // A History-panel jump over 200 steps each way: one replay, not one object index per step.
  for (let k = 0; k < 200; k++) { const before = U.mark(e.project, {}); const it = e.project.documents[0].items; for (let j = 0; j < 20; j++) it[(k * 131 + j * 977) % it.length].x += .1; U.checkpoint(e.history, e.future, before); J.touch(e.project); J.sync(); }
  const tip = json(e.project), steps = e.history.length - 1;
  let t = clock(); e.go(-steps); const back = clock() - t; J.sync();
  t = clock(); e.go(steps); const fwd = clock() - t; J.sync();
  assert.equal(json(e.project), tip, "back and forward over " + steps + " steps lands on the same design");
  assert.ok(back < 300 && fwd < 300, "a " + steps + "-step jump each way: " + back.toFixed(1) + " / " + fwd.toFixed(1) + " ms");
  console.log("jump over " + steps + " steps: back " + back.toFixed(1) + " ms, forward " + fwd.toFixed(1) + " ms");
}
// ---- rollback reverts in-place changes nobody touched (editor endDrag cancel, a failed edit) --------
// Mirroring a part while dragging, then Esc, used to leave it moved and mirrored: rollback() trusted the
// shadow, which had not seen the untouched change. And a live repour's commit recorded mid-drag (the
// part at its dragged place) made the next undo return to that mid-drag place after the cancel.
{
  const e = editor(board(50));
  const S0 = json(e.project), mark = U.mark(e.project, {current: "b1"});
  I(e.project)[5].x += 3; I(e.project)[5].mirror = true;          // in place, no touch
  assert.equal(U.rollback(mark), e.project, "rolled back in place");
  assert.equal(json(e.project), S0, "an untouched change since the mark is rolled back");
  const drag = U.mark(e.project, {current: "b1"}), x0 = I(e.project)[5].x;
  I(e.project)[5].x = x0 + 7;                                       // the drag moves the part
  e.derive(p => { B(p).pcbDrawing.pours[1] = {...B(p).pcbDrawing.pours[1], data: "D".repeat(500)}; });
  J.sync();                                                         // an idle pass records the mid-drag state
  I(e.project)[5].x = x0;                                           // Esc restores the part (no touch)
  U.rollback(drag);
  assert.equal(json(e.project), S0, "the cancelled drag leaves nothing, the mid-drag pour included");
  e.edit(p => { I(p)[9].x += 1; }); e.go(-1);
  assert.equal(json(e.project), S0, "the next undo returns to the state before the drag, not to a mid-drag one");
}
// A drag dropped back where it started records nothing: changes(mark, live) is empty, even when an
// idle pass recorded the mid-drag position (editor.js endDrag then adds no undo step).
{
  const e = editor(board(50));
  const drag = U.mark(e.project, {current: "b1"}), x0 = I(e.project)[5].x;
  I(e.project)[5].x = x0 + 4; J.touch(e.project); J.sync();          // moved away, recorded
  I(e.project)[5].x = x0; J.touch(e.project);                         // and back
  assert.equal(U.changes(drag, {live: true}).length, 0, "a round-trip drag is no change");
  I(e.project)[5].x = x0 + 1; J.touch(e.project);
  assert.equal(U.changes(drag, {live: true}).length, 1, "a real move is a change");
  // unchanged() sees in-place edits nobody reported (a drag mutates without touch()).
  const m2 = U.mark(e.project, {current: "b1"});
  I(e.project)[10].x += 2;                                         // a part (index 10)
  assert.equal(U.unchanged(m2, e.project), false, "an unreported move is seen");
  I(e.project)[10].x -= 2;
  assert.equal(U.unchanged(m2, e.project), true, "moved back: unchanged");
}
// Paint-time readers can distinguish an unrecorded edit from an empty committed journal range.
{
  const e = editor(board(50)), d = B(e.project), item = d.items[5];
  const drag = U.mark(e.project, {current: d.id}), start = J.recordedChanges(d).seq;
  item.x += 1;
  assert.equal(U.unchanged(drag, e.project), false);
  U.checkpoint(e.history, e.future, drag, "Move part");
  const move = J.recordedChanges(d, start);
  assert.deepEqual([...move.ids], [item.id]);
  assert.equal(move.items.get(item.id), item);
  e.go(-1);
  const undo = J.recordedChanges(d, move.seq);
  assert.deepEqual([...undo.ids], [item.id]);
  assert.equal(undo.items.get(item.id).x, 5);
  e.go(1);
  const redo = J.recordedChanges(d, undo.seq);
  assert.deepEqual([...redo.ids], [item.id]);
  assert.equal(redo.items.get(item.id).x, 6);

  const outer = J.outer(), libraryVersion = J.libraryVersion();
  e.edit(p => { p.library[0].footprint = {name: "Replacement footprint"}; });
  assert.deepEqual(J.recordedChanges(d, redo.seq), {seq: null, ids: null, items: null});
  assert.equal(J.unrecorded(), true, "reading the committed journal does not synchronize it");
  const library = J.changed(d, redo.seq);
  assert.equal(library.ids.size, 0);
  assert.ok(J.outer() > outer, "a library edit invalidates dependencies outside the items");
  assert.ok(J.libraryVersion() > libraryVersion, "in-place definition edits invalidate geometry caches");
  const afterLibrary = J.libraryVersion();

  item.x += .5; J.record(e.project);
  const visibleCommit = J.recordedChanges(d, library.seq);
  assert.deepEqual([...visibleCommit.ids], [item.id]);
  assert.equal(J.unrecorded(), false, "a visible commit can paint from the journal immediately");

  e.derive(() => { d.pcbDrawing.pours[0] = {...d.pcbDrawing.pours[0], data: "changed pour"}; });
  assert.deepEqual(J.recordedChanges(d, visibleCommit.seq), {seq: null, ids: null, items: null});
  assert.equal(J.changed(d, visibleCommit.seq).ids.size, 0, "the pour cache is separate from the item journal");
  assert.equal(J.libraryVersion(), afterLibrary, "copper updates do not invalidate library geometry");
  e.edit(p => { p.documents = p.documents.filter(doc => doc === d); });
  J.sync();
  assert.equal(J.recordedChanges(d, library.seq).ids, null, "document replacement invalidates the prior cursor");
}
// Feedback for a one-part replay reads only direct references already in its journal.
{
  const p = board(25600), d = B(p), items = d.items, item = items[0], history = [], future = [];
  U.reset();
  const before = U.mark(p,{current:d.id}), x = item.x;
  U.checkpoint(history,future,before,"Move part");
  item.x += 1;
  J.record(p,{doc:d,items:[item]});
  function feedback(n, expected) {
    U.jump(history,future,U.mark(p,{current:d.id}),n);
    assert.equal(item.x,expected);
    const parse = JSON.parse, stringify = JSON.stringify;
    Object.defineProperty(d,"items",{get(){assert.fail("feedback walked the board");},configurable:true});
    JSON.parse = JSON.stringify = () => assert.fail("feedback serialized an item");
    let change;
    try { change = U.motion(d,400); }
    finally {
      JSON.parse = parse; JSON.stringify = stringify;
      Object.defineProperty(d,"items",{value:items,writable:true,configurable:true,enumerable:true});
    }
    assert.equal(change.changed.length,1);
    assert.equal(change.changed[0],item);
    assert.deepEqual(change.removed,[]);
    assert.equal(U.motion(d,400),null);
  }
  feedback(-1,x);
  feedback(1,x+1);
  U.reset();
}
// Undoing a deletion highlights the restored reference. Redo retains the removed reference.
{
  const e = editor(board(8)), d = B(e.project), item = d.items[5];
  e.edit(() => {d.items.splice(5,1);});
  e.go(-1);
  assert.deepEqual(U.motion(d,400),{changed:[item],removed:[]});
  e.go(1);
  assert.deepEqual(U.motion(d,400),{changed:[],removed:[item]});
  e.edit(() => board(8));
  e.go(-1);
  assert.equal(U.motion(d,400),null,"project replacement leaves no safe highlight range");
  U.reset();
}
// A grid edit records an exact cell delta. General item edits keep the full
// fallback, including a second scope touching that same table by ID.
{
  require("../../app/kernel/format2/source-file.js");require("../../app/kernel/records/table-data.js");
  const T=WaffleTableData,history=[],future=[];
  let serial=0,state=T.create(70,2,()=>"axis-"+(++serial));
  state=T.batch(state,state.rows.flatMap(row=>state.columns.map(column=>({
    rowId:row.id,columnId:column.id,content:{kind:"literal",text:'}, { ["a,b"] \\ '+row.id}
  }))));
  const doc={id:"sheet",kind:"schematic",name:"Table",items:[]},project={id:"project",library:[],documents:[doc]};
  const item={id:"table",kind:"textframe",text:"Original",opaque:{cells:null},widget:{type:"table",state}};
  doc.items.push(item);
  U.reset();U.mark(project);U.prime();
  function edit(mutate,{compound=false,explicit=true,mixed=false}={}){
    const before=U.mark(project),prior=item.widget.state,stats=J.stats();
    item.widget={...item.widget,state:mutate(prior)};
    if(compound)item.text="Scoped frame and cell";
    if(mixed)item.widget.state.columns[0].title="A changed in place";
    const scope=T.cellUndoScope(doc,item,prior,item.widget.state);
    U.checkpoint(history,future,before,"Edit table");
    J.record(project,mixed?[scope,{doc,items:[item.id]}]:explicit?scope:{doc,items:[item]});
    assert.equal(J.stats().tableCells-stats.tableCells,explicit&&!compound&&!mixed?1:0);
    assert.equal(J.stats().tableSnapshots,stats.tableSnapshots);
    return {before,json:JSON.stringify(project),hash:J.hash()};
  }
  const change=(r,c,text)=>s=>T.change(s,state.rows[r].id,state.columns[c].id,{content:text===null?null:{kind:"literal",text}});
  const start=JSON.stringify(project), initialHash=J.hash();
  const first=edit(change(32,0,'new, }, \\ "quoted"'));
  const second=edit(change(32,1,null));
  const third=edit(change(32,1,"Restored to the end as a new cell"));
  const full=edit(change(0,0,"Compound"),{compound:true});
  const mixed=edit(change(0,1,"Second hint"),{mixed:true});
  const pre=J.stats().tableSnapshots;
  const summary=U.changeSummary(first.before,second.before);
  assert.deepEqual(summary.rows[0].modified[0][1].widget.state,{tableVersion:1,cellsChanged:true});
  assert.equal(J.stats().tableSnapshots,pre);
  const actual=()=>JSON.stringify(project);
  function go(dir,text,hash){
    assert.ok(U.jump(history,future,U.mark(project),dir));
    assert.equal(actual(),text);
    assert.equal(J.hash(),hash);
    assert.equal(doc.items[0],item);
  }
  go(-1,full.json,full.hash);go(-1,third.json,third.hash);
  const beforeReplay=J.stats().tableSnapshots;
  go(-1,second.json,second.hash);go(-1,first.json,first.hash);go(-1,start,initialHash);
  go(1,first.json,first.hash);go(1,second.json,second.hash);go(1,third.json,third.hash);
  assert.equal(J.stats().tableSnapshots,beforeReplay);
  go(1,full.json,full.hash);go(1,mixed.json,mixed.hash);
  go(-3,second.json,second.hash);
  const alternate=edit(change(69,0,"Alternate branch"));
  const branch=U.branches().at(-1),tip=branch.trees.at(-1);
  assert.equal(JSON.stringify(U.project(tip)),mixed.json);
  assert.equal(actual(),alternate.json);
  U.adopt(history,future,U.mark(project),tip);
  assert.equal(actual(),mixed.json);
  go(-1,alternate.json,alternate.hash);
  const [old,newer]=summary.details()[0].modified[0];
  assert.equal(JSON.stringify(old),JSON.stringify(JSON.parse(start).documents[0].items[0]));
  assert.equal(JSON.stringify(newer),JSON.stringify(JSON.parse(first.json).documents[0].items[0]));
  for(let i=0;i<520;i++)edit(change(1,1,String(i)));
  assert.ok(history.length<=U.limits.MAX_STEPS);
  assert.ok(U.stats().bytes<4*1048576,"retained history accounts for only the scoped cell chunks");
  assert.equal(U.stats().mismatch,0);
  U.reset();
}
// Hashing the shadow in idle callbacks: one that timed out (the browser gave no idle period, as headless
// Chrome on macOS) hashes for its own few milliseconds, not 256 values, so a board's warm-up ends.
{
  const jobs = new Map();
  let id = -1; // starts at 0 to cover 0-based scheduler handles
  const previous = U.scheduler({idle(fn) {jobs.set(++id, fn); return id;}, cancel(job) {jobs.delete(job);}});
  try {
    U.reset();
    const tracks = Array.from({length: 3000}, (_, i) => ({id: "t" + i, kind: "track", layer: "Top", width: .2, points: [[i, 0], [i + .5, 0]]}));
    const p = {id: "p", library: [], documents: [{id: "d", kind: "pcb", items: tracks}]};
    U.mark(p);
    assert.equal(jobs.size, 1, "marking a project hashes its shadow later");
    const [job, warm] = jobs.entries().next().value;
    assert.equal(job, 0, "0-based handle is tracked");
    jobs.delete(job);
    warm({didTimeout: true, timeRemaining: () => 0});
    assert.equal(jobs.size, 0, "a timed-out idle callback hashes the 3,000-object shadow without asking for another");
    // Switching schedulers while a timer or touch is pending still cancels on the scheduler that created it.
    tracks[0].width = .3;
    J.touch(p);
    assert.equal(jobs.size, 1, "touch schedules idle recording on the active scheduler");
    U.scheduler(null);
    J.sync(p);
    assert.equal(jobs.size, 0, "sync cancels pending touch work on the scheduler that created it");
    U.reset();
    U.scheduler({idle(fn) {jobs.set(++id, fn); return id;}, cancel(job) {jobs.delete(job);}});
    U.mark({id: "p2", library: [], documents: [{id: "d", kind: "pcb", items: tracks}]});
    assert.equal(jobs.size, 1, "a second mark schedules warm-up on the active scheduler");
    U.scheduler(null);
    U.reset();
    assert.equal(jobs.size, 0, "reset cancels pending work on the scheduler that created it");
  } finally { U.reset(); U.scheduler(previous); }
}
// ---- outside changes: they enter without a step, and Undo stays each step's own ------------------------
// Whatever somebody else puts into the project between a step and its Undo (a sheet read late, a file changed on
// disk), Undo, Redo, a History preview and a branch switch change what the steps changed and nothing else. A step
// is lost only when the outside change touched what it touched, and always then. A drag under way meanwhile is one step
// when it is dropped, with what a peer changed during it, or nothing; a release takes the steps before it, and a drag
// goes on from there. Random sequences against a plain model: the project as a map from path to value, a step as the
// paths it changed. The lists and fields come from a walk of the project, so a new one is covered as soon as the
// fixture has it.
{
  const plain = v => v !== null && typeof v === "object" && !Array.isArray(v), told = v => v !== undefined && typeof v !== "function";
  const byId = (list, path) => list.length ? list.every(e => plain(e) && e.id != null) : /\/(items|documents|library|layoutBlocks)$/.test(path);
  // Every container and list of the project: [path, value, its owner, its key], an element of a list by its id.
  function places(o, path = "", depth = 0, out = [[path, o]]) {
    for (const [key, v] of Object.entries(o)) {
      const at = path + "/" + key;
      if (Array.isArray(v)) { out.push([at, v, o, key]); if (at === "/documents") for (const d of v) out.push([at + "/" + d.id, d]), places(d, at + "/" + d.id, 1, out); }
      else if (plain(v) && depth < 2) { out.push([at, v, o, key]); places(v, at, depth + 1, out); }
    }
    return out;
  }
  const shape = path => path.replace(/\/documents\/[^/]+/, "/documents/*");
  // The project as path -> value, and the order of each list whose elements have ids (the library is read by id only).
  function read(p) {
    const values = new Map(), orders = new Map();
    for (const [path, v] of places(p)) {
      if (Array.isArray(v) && !byId(v, path)) { values.set(path, json(v)); continue; }
      values.set(path, "here");
      if (!Array.isArray(v)) { for (const [k, x] of Object.entries(v)) if (told(x) && !Array.isArray(x) && !values.has(path + "/" + k)) values.set(path + "/" + k, json(x)); continue; }
      if (path !== "/library") orders.set(path, v.map(e => e.id));
      if (path !== "/documents") for (const e of v) { assert.ok(!values.has(path + "/" + e.id), "one object with the ID " + e.id); values.set(path + "/" + e.id, json(e)); }
    }
    return {values, orders};
  }
  const diff = (a, b) => new Map([...new Set([...a.keys(), ...b.keys()])].filter(k => a.get(k) !== b.get(k)).map(k => [k, [a.get(k), b.get(k)]]));
  const meet = (a, b) => [...a].some(x => [...b].some(y => x === y || x.startsWith(y + "/") || y.startsWith(x + "/")));
  const dangling = p => { const ids = new Set(p.library.map(d => d.id)); return p.documents.flatMap(d => d.items.filter(i => i.kind === "part" && !ids.has(i.def))); };
  const fixture = () => { const p = board(12); for (const i of I(p)) if (i.kind === "part") i.def = "d" + i.x; return Object.assign(p, {layoutBlocks: [{id: "lb1", name: "Block"}], settings: {snap: true, width: 1}}); };
  const samples = new Map(places(fixture()).filter(([, v]) => Array.isArray(v)).map(([path, v]) => [shape(path), json(v[0])]));
  const seen = {user: new Set(), outside: new Set()}, count = {undo: 0, redo: 0, branch: 0, preview: 0, kept: 0, lost: 0, late: 0, cursor: 0, replaced: 0, dropped: 0, cancelled: 0, release: 0, apart: 0, peer: 0};

  function sequence(seed, steps, many) {
    let uid = 0, clean = null;
    const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; }, pick = a => a[rnd(a.length)], id = t => t + ++uid;
    const e = editor(fixture()), p = e.project, log = new Map(), lines = new Map(), foreign = new Set(), gone = new Map();   // gone: how many steps took a definition out
    let line = [], spot = "", held = null;   // the steps applied, oldest first; the place the user worked at last; the drag under way
    const worked = () => places(p).find(([path]) => path === spot);
    function make(path) {
      const made = JSON.parse(samples.get(shape(path)));
      if (!plain(made)) return made;
      if (path === "/documents") { for (const i of made.items) i.id = id("i"); made.id = id("s"); return made; }
      if (!byId([made], path)) return {...made, v: id("v")};
      Object.assign(made, {id: id("i"), v: id("v")});
      if (path.endsWith("/items")) Object.assign(made, rnd(3) ? {kind: "text", def: undefined} : {kind: "part", def: pick(p.library).id});
      return made;
    }
    // One change somewhere. Returns the paths it wrote as a whole although their content may be the same.
    function change(who, [path, v, owner, key] = pick(places(p))) {
      const wrote = [];
      seen[who].add(shape(path));
      if (Array.isArray(v)) {
        if (!byId(v, path)) wrote.push(path);
        const c = rnd(8), ids = byId(v, path), used = who === "outside" && path === "/library";   // (a definition removed outside stays in the window)
        if (c < 3 || !v.length) {
          const come = Array.from({length: 1 + (rnd(9) ? rnd(2) : many)}, () => make(path));
          // (A definition taken out comes back under its ID when it is placed from the library again.)
          const back = path === "/library" && rnd(2) && [...gone.keys()].find(k => !v.some(d => d.id === k.slice(9)));
          if (back) come[0].id = back.slice(9);
          v.splice(rnd(3) ? rnd(v.length + 1) : v.length, 0, ...come);
        }
        else if (c < 5) { if (!used && (v.length > 1 || !["/documents", "/library"].includes(path))) { const at = rnd(v.length), [x] = v.splice(at, 1); if (path === "/library" && dangling(p).length) v.splice(at, 0, x); } }
        else if (c < 6 && ids && path !== "/documents") {
          // (The user's edit of a definition puts another object with its ID in its place, WaffleLibrary.replaceDef.)
          if (path === "/library" && who === "user" && rnd(4)) { const at = rnd(v.length); v[at] = {...v[at], v: id("v")}; count.replaced++; } else pick(v).v = id("v");
        }
        else if (c < 7 && ids && v.length > 1) { v.push(v.shift()); wrote.push(...v.map(x => path + "/" + x.id)); if (who === "outside") for (const s of log.values()) s.before.orders.delete(path), s.after.orders.delete(path); }
        else owner[key] = [...v];
      } else if (owner && rnd(4) === 0) { owner[key] = {...JSON.parse(json(v)), v: id("v")}; wrote.push(path); }
      else { const fields = Object.keys(v).filter(k => told(v[k]) && typeof v[k] !== "object" && !["id", "kind", "format"].includes(k)); if (rnd(4) || !fields.length) v[rnd(2) && fields.length ? pick(fields) : id("k")] = id("v"); else delete v[pick(fields)]; }
      return wrote;
    }
    const entry = (before, wrote) => { const after = read(p), moved = diff(before.values, after.values); return {before, after, moved, touched: new Set([...moved.keys(), ...wrote])}; };
    // The project after steps are taken back (newest first) and others made again: their paths, and nothing else.
    function expected(from, back, forward) {
      const values = new Map(from.values), orders = new Map();
      for (const [sids, side] of [[back, 0], [forward, 1]]) for (const s of sids) {
        for (const [k, was] of log.get(s).moved) if (was[side] === undefined) values.delete(k); else values.set(k, was[side]);
        for (const [k, ids] of (side ? log.get(s).after : log.get(s).before).orders) orders.set(k, ids);
      }
      return {values, orders};
    }
    function same(got, want, what) {
      assert.deepEqual([...diff(want.values, got.values)].slice(0, 3), [], what);
      for (const [path, ids] of want.orders) { const now = got.orders.get(path); if (now) { const a = new Set(ids.filter(x => !foreign.has(x))), b = new Set(now); assert.deepEqual(now.filter(x => a.has(x)), ids.filter(x => a.has(x) && b.has(x)), what + ": the order of " + path); } }
    }
    function move(back, forward, state, go, steps = [...back, ...forward]) {
      if (clean && back.length) clean.undone = true;
      const from = read(p), want = expected(from, back, forward), broken = dangling(p).length;
      const preview = read(U.project(state));
      go();
      const got = read(p);
      same(got, want, "it changes what the steps changed"); same(preview, want, "the preview shows the state");
      assert.deepEqual(preview.orders, got.orders, "and its order");
      // What the steps did not touch keeps its order, whoever put it there.
      const touched = new Set(steps.flatMap(s => [...log.get(s).touched]));
      for (const [path, ids] of from.orders) { const now = got.orders.get(path) || [], stays = new Set(ids.filter(x => !touched.has(path + "/" + x) && now.includes(x))); assert.deepEqual(now.filter(x => stays.has(x)), [...stays], "the order of what no step touched"); }
      if (!broken) assert.equal(dangling(p).length, 0, "every part keeps its definition");
      count.preview++;
    }
    // (A step that Undo no longer holds counts as outside for a reader that takes the two apart.)
    const yielded = sids => { for (const s of sids) for (const k of log.get(s).touched) clean?.outside.add(k); };
    // An outside change: the steps that go are the ones up to the newest that changed the same.
    function enter(options, fn) {
      if (held?.doc === options.doc) held?.back();   // (A document that changed is read whole: what is dragged in it stands where the file has it.)
      const before = read(p), h = e.history.map(s => s.sid), f = e.future.map(s => s.sid);
      let wrote;
      const lost = U.reconcile(p, () => { wrote = fn() || []; }, {...options, held: held?.mark}), {moved, touched} = entry(before, wrote);
      for (const k of moved.keys()) clean?.outside.add(k);
      const h2 = h.length - e.history.length, f2 = f.length - e.future.length;
      assert.equal(lost, h2 + f2, "it says how many steps are gone");
      assert.deepEqual([e.history.map(s => s.sid), e.future.map(s => s.sid)], [h.slice(h2), f.slice(f2)], "the oldest steps go");
      // A definition it brings or uses is the project's from now on, whichever step added or removed it.
      for (const [k, [was, now]] of moved) {
        if (was === undefined) foreign.add(k.split("/").at(-1));
        const held = now === undefined ? undefined : k.startsWith("/library/") ? was === undefined && k : k.includes("/items/") && JSON.parse(now).def && "/library/" + JSON.parse(now).def;
        if (held && gone.has(held)) touched.add(held);   // (Undo stops where a step knew another definition with that ID.)
        if (held) { clean?.outside.add(held); foreign.add(held.slice(9)); for (const s of log.values()) if (s.moved.get(held)?.includes(undefined)) s.moved.delete(held); }
      }
      const newest = (list, paths, key) => list.findLastIndex(s => meet(log.get(s)[key].keys(), paths)) + 1;
      // (A drag under way holds what a peer changed since its mark, or starts behind it: then every step before it is gone.)
      const peers = held?.peers || [], start = held && U.project(held.mark);
      assert.ok(!held || start, "a drag under way keeps the place its step starts at");
      const from = peers.length && read(start).values, p2 = peers.filter(s => [...log.get(s).moved].some(([k, [was]]) => from.get(k) !== was)).length;
      for (const [list, n] of [[h, h2], [f, f2], [peers, p2]]) {
        assert.ok(n >= newest(list, moved.keys(), "moved"), "no step is kept that changed what the outside change changed");
        assert.ok(n <= newest(list, touched, "touched") || list === h && p2, "no step is lost that the outside change did not touch: " + n);
      }
      yielded(peers.splice(0, p2));
      for (const br of U.branches()) { const there = lines.get(br); let k = 0; while (there[k] === line[k] && k < there.length) k++; assert.ok(!there.slice(k).some(s => meet(log.get(s).moved.keys(), moved.keys())), "nor a branch"); }
      yielded(h.slice(0, h2));
      count.lost += lost; count.kept += e.history.length + e.future.length;
      return lost;
    }
    const forked = applied => { for (const br of U.branches()) if (!lines.has(br)) lines.set(br, [...applied, ...br.trees.map(t => t.sid)]); };
    const step = (name, before, wrote) => { e.history.at(-1).sid = name; log.set(name, entry(before, wrote)); for (const [k, [, now]] of log.get(name).moved) if (now === undefined && k.startsWith("/library/")) gone.set(k, (gone.get(k) || 0) + 1); };
    const actions = {
      edit() {
        const before = read(p), wrote = [], name = id("step");
        spot = rnd(3) ? pick(places(p).filter(([path, v]) => rnd(4) === 0 || Array.isArray(v) && byId(v, path)).concat([["/library"]]))[0] : "/library";
        e.edit(() => { for (let k = 1 + rnd(3); k > 0; k--) wrote.push(...change("user", rnd(3) ? worked() : undefined)); }); J.sync();
        step(name, before, wrote); forked(line); line = [...line, name];
      },
      undo() {
        if (!e.history.length) return;
        const k = 1 + rnd(Math.min(3, e.history.length)), sids = e.history.slice(-k).map(s => s.sid).reverse();
        move(sids, [], e.history.at(-k), () => e.go(-k));
        sids.forEach((s, i) => { e.future.at(i - k).sid = s; }); line = line.slice(0, -k); count.undo++;
      },
      redo() {
        if (!e.future.length) return;
        const k = 1 + rnd(Math.min(3, e.future.length)), sids = e.future.slice(-k).map(s => s.sid).reverse();
        move([], sids, e.future.at(-k), () => e.go(k));
        sids.forEach((s, i) => { e.history.at(i - k).sid = s; }); line = [...line, ...sids]; count.redo++;
      },
      branch() {
        const br = pick(U.branches());
        if (!br) return;
        const t = rnd(br.trees.length), there = lines.get(br).slice(0, lines.get(br).length - br.trees.length + t + 1), before = read(p), name = id("step");
        let k = 0; while (k < line.length && line[k] === there[k]) k++;
        move(line.slice(k).reverse(), there.slice(k), br.trees[t], () => e.go(0, br.trees[t]), [...line, ...there]);
        step(name, before, [...line, ...there].flatMap(s => [...log.get(s).touched])); forked(line); line = [...line, name]; count.branch++;
      },
      // A sheet read late, with the definition it uses unless the project has it (placed here by a step, say). It only adds.
      late() {
        const known = rnd(2) ? [...gone.keys()] : [...log.values()].flatMap(s => [...s.moved.keys()].filter(k => k.startsWith("/library/"))), path = rnd(3) && known.length ? pick(known) : "/library/" + id("late");
        const def = {id: path.slice(9), name: "Late"}, sheet = {...make("/documents"), items: [{id: id("i"), kind: "part", def: def.id}]}, there = p.library.some(d => d.id === def.id), n = U.branches().length;
        // Whether a step knew another definition with that ID: one taken out and another placed, or one edited or moved.
        const times = gone.get(path) || 0, steps = [...log.values()].filter(s => s.touched.has(path)).map(s => s.moved.get(path) || []);
        const other = there ? times > 0 : times > 1 || steps.some(([was, now]) => !was === !now) || steps.filter(([was]) => !was).length > 1;
        const lost = enter({library: [def], structureChanged: true}, () => { p.documents.splice(rnd(p.documents.length + 1), 0, sheet); if (!there) p.library.splice(rnd(p.library.length + 1), 0, def); });
        if (!other) { assert.equal(lost, 0, "a sheet read late costs no step"); assert.equal(U.branches().length, n, "nor a branch"); count.late++; }
      },
      outside() {
        const at = rnd(2) && worked() || pick(places(p)), doc = p.documents.find(d => (at[0] + "/").startsWith("/documents/" + d.id + "/"));
        enter({doc, library: true, structureChanged: true, fields: true}, () => change("outside", at));
      },
      between() { actions.undo(); actions.outside(); actions.redo(); },
      // Released here, or read from disk with the project's own fields.
      release() {
        const disk = rnd(2) ? [{fields: true}] : undefined, before = read(p);
        if (disk) change("outside", pick(places(p).filter(([path]) => !/^\/(documents|library)/.test(path))));
        for (const k of diff(before.values, read(p).values).keys()) clean?.outside.add(k);
        yielded(line);
        if (held) yielded(held.peers.splice(0));
        U.seal(e.history, e.future, disk, held?.mark); count.release++;
        assert.equal(e.history.length + e.future.length + U.branches().length, 0, "a release takes every step");
      },
      // A peer's edit of another object while a drag is under way. (It is recorded with the drag's mark: nothing has told of the drag yet.)
      peer() {
        const free = d => d.items.filter(i => !held.items.includes(i)), doc = pick(p.documents.filter(d => free(d).length)), before = read(p), name = id("peer");
        if (!doc) return;
        const item = pick(free(doc));
        J.peerPatch(p, () => { item.v = id("v"); J[uid % 2 ? "record" : "recordLater"](p, {doc, items: [item]}, held.mark); });
        log.set(name, entry(before, [])); held.items.push(item); held.peers.push(name); spot = "/documents/" + doc.id + "/items"; count.peer++;
      },
      drag() {
        const doc = pick(p.documents.filter(d => d.items.length));
        if (!doc) return;
        const item = pick(doc.items), had = "x" in item, x = item.x;
        const hint = {doc, items: [item]}, back = () => { if (had) item.x = x; else delete item.x; }, there = () => p.documents.includes(doc) && doc.items.includes(item), name = id("step");
        held = {doc, items: [item], back, mark: U.mark(p), peers: []};
        for (let k = 1 + rnd(3); k > 0 && there(); k--) { item.x = id("v"); const by = pick(["late", "outside", "outside", "peer", "peer", "release", ""]); if (by && (by !== "release" || !rnd(4))) actions[by](); }
        const {mark, peers} = held, to = item.x; held = null;
        back(); const before = expected(read(p), [...peers].reverse(), []); item.x = to;
        if (!there() || !rnd(3)) { U.rollback(mark, hint); same(read(p), before, "a cancelled drag leaves nothing"); count.cancelled++; return; }
        if (rnd(4)) item.x = id("v");
        const moved = item.x !== x || peers.length > 0;
        assert.equal(U.unchanged(mark, p, hint), !moved, "a drop knows whether it moved anything");
        if (!moved) return;
        U.checkpoint(e.history, e.future, mark, "drag"); J.touch(p, hint); J.sync();
        step(name, before, peers.flatMap(s => [...log.get(s).touched])); forked(line); line = [...line, name]; count.dropped++;
      }
    };
    // A reader that asks what changed since a moment is told of every change, or that the store cannot say.
    function cursors() {
      const now = read(p);
      if (clean) {
        const moved = [...diff(clean.values, now.values).keys()], name = k => k.split("/").at(-1);
        const edits = J.itemEdits(p, clean.cursor), saved = U.savedChanges(clean.saved), view = U.savedView(clean.saved), review = U.sinceReview(clean.review);
        if (edits?.updates) { const ids = new Set([...edits.updates.map(u => u.after.id), ...edits.structure.flatMap(s => [...s.added.map(i => i.id), ...s.removed])]); assert.deepEqual(moved.filter(k => !ids.has(name(k))), [], "a live session is told"); }
        if (saved) assert.deepEqual(moved.filter(k => k.startsWith("/documents/") && !saved.has(k.split("/")[2])), [], "a tab knows its document changed");
        if (view) assert.deepEqual([...diff(clean.values, read(view.project()).values)], [], "the saved state reads as it was");
        if (review) assert.ok(review.length || !moved.length, "a reviewed restore is told");
        const outside = U.outsideSince(clean.saved);
        if (outside) {
          const then = read(outside.project), edits = J.itemEdits(p, outside.cursor), own = edits?.updates && new Set([...edits.updates.map(u => u.after.id), ...edits.structure.flatMap(s => [...s.added.map(i => i.id), ...s.removed])]);
          if (!clean.undone) assert.deepEqual([...diff(clean.values, then.values).keys()].filter(k => !meet([k], clean.outside)), [], "what came from outside holds no edit");
          if (own) assert.deepEqual([...diff(then.values, now.values).keys()].filter(k => !own.has(name(k))), [], "and the edits hold nothing that came from outside");
          count.apart++;
        }
        if (edits?.updates || saved || view || review) count.cursor++;
      }
      if (!clean || rnd(4) === 0) clean = {values: now.values, outside: new Set(), cursor: J.itemEdits(p, null, true).cursor, saved: U.savedMark(p), review: U.reviewMark(p)};
    }
    let at = 0, action;
    try {
      for (; at < steps; at++) { action = pick(["edit", "edit", "edit", "edit", "edit", "undo", "undo", "redo", "between", "branch", "late", "outside", "outside", "drag", "drag", ...(rnd(6) ? [] : ["release"])]); actions[action](); cursors(); }
      const k = e.history.length, tip = read(p);
      if (k) { e.go(-k); e.go(k); same(read(p), tip, "all the way back and forward again"); }
    } catch (error) { error.message = "after action " + at + " (" + action + ") of a sequence: " + error.message; throw error; }
  }
  globalThis.ATRIUM_UNDO_VERIFY = "throw";
  try {
    const runs = 240, t = clock();
    for (let n = 1; n <= runs; n++) sequence(n * 7919, n % 4 ? 48 : 140, n % 6 ? 2 : 40);   // (short ones meet more lists no outside change was in yet)
    const every = [...new Set(places(fixture()).map(([path]) => shape(path)))].sort();
    for (const who of ["user", "outside"]) assert.deepEqual(every.filter(x => !seen[who].has(x)), [], who + " changed every list and container of the project");
    for (const [what, n] of Object.entries(count)) assert.ok(n > runs, what + " was exercised: " + json(count));
    console.log("outside changes: " + runs + " sequences, " + json(count) + ", " + Math.round(clock() - t) + " ms");
  } finally { globalThis.ATRIUM_UNDO_VERIFY = undefined; U.reset(); }
}
// Phase A regressions: savedPath after derived repour inversion + Undo + Redo back onto log, and yieldTo root "" clash.
{
  U.reset();
  const h = [], f = [];
  const p = {id: "p-saved", library: [], documents: [{id: "d1", kind: "pcb", items: [{id: "t1", kind: "track", width: 0.2}], pcbDrawing: {pours: []}}]};
  let b = U.mark(p);
  p.documents[0].items[0].width = 0.3; U.checkpoint(h, f, b, "Edit 1"); J.record(p);
  b = U.mark(p);
  p.documents[0].items[0].width = 0.4; U.checkpoint(h, f, b, "Edit 2"); J.record(p);
  const saved = U.savedMark(p);
  assert.ok(U.jump(h, f, U.mark(p), -1), "undo edit 2");
  // Derived repour happens while undone past the saved moment.
  p.documents[0].pcbDrawing.pours = [{id: "pr1", islands: []}];
  J.record(p, {doc: p.documents[0], fields: ["pcbDrawing"]});
  assert.ok(U.jump(h, f, U.mark(p), -1), "undo edit 1");
  assert.ok(U.savedChanges(saved) !== null, "savedPath finds saved moment in redo stack after derived inversion");
  assert.ok(U.jump(h, f, U.mark(p), 2), "redo back to saved state");
  const changesAtSaved = U.savedChanges(saved);
  assert.ok(changesAtSaved !== null && changesAtSaved.size === 0, "savedPath finds saved moment at shifted log index after Redo");
  // Root "" outside change clashes with earlier history steps via U.reconcile / yieldTo.
  const b3 = U.mark(p);
  p.documents[0].items[0].width = 0.5; U.checkpoint(h, f, b3, "Edit 3"); J.record(p);
  const beforeRoot = h.length;
  U.reconcile(p, () => { p.name = "Replaced"; p.documents = [{id: "d2", kind: "pcb", items: []}]; }, {history: h, future: f, fields: true, structureChanged: true});
  assert.ok(h.length <= beforeRoot, "outside change runs cleanly with yieldTo");
  U.reset();
}
// ---- undeclared nested mutations: 100% Undo/Redo, journal, hash, and serialization parity -------------
{
  const p = board(600), d = B(p);
  const part = d.items.find(i => i.kind === "part");
  const track = d.items.find(i => i.kind === "track");
  const via = {id: "v-nested", kind: "via", x: 10, y: 20, diameter: .6, drill: .3, net: "N1"};
  part.pinNets = {"1": "N1", "2": "GND"};
  part.fields = {mpn: "RC0603", meta: {tags: ["a", "b"], rev: 1}};
  d.items.push(via);
  const e = editor(p), states = [json(p)];
  J.touch(p); J.sync(p);
  const seq0 = J.recordedChanges(d, null).seq;
  assert.equal(J.elementText(d, via, d.items.indexOf(via)), json(via), "elementText returns exact JSON for snapshot items");
  const steps = [
    // Nested in-place point mutation (same array refs)
    () => { track.points[0][0] += 1.25; },
    () => { track.points.push([5, 6]); },
    () => { track.points[1].push(0); }, // non-2-tuple falls off point-array fast path
    () => { track.points = [[0, 0], [1, 1]]; }, // back to 2-tuple point array
    // Nested pinNets in-place mutations and key delete/add/reorder
    () => { part.pinNets["1"] = "VCC"; },
    () => { delete part.pinNets["2"]; part.pinNets["3"] = "SDA"; },
    () => { const pn = part.pinNets; delete pn["1"]; pn["1"] = "VCC"; },
    // Nested fields & arrays
    () => { part.fields.meta.tags[1] = "c"; part.fields.meta.rev = 2; },
    () => { part.fields.extra = [1, undefined, NaN, Infinity, -0, null, false]; },
    // Key reorder on top-level item
    () => { const net = via.net; delete via.net; via.net = net; },
    // Non-finite / -0 / custom toJSON / null-prototype edge cases
    () => { via.x = -0; via.weird = NaN; },
    () => { via.custom = {toJSON() { return {k: 42}; }}; },
    () => { delete via.custom; via.nullProto = Object.assign(Object.create(null), {a: 1, b: "x"}); },
    // Pour mutation and replacement
    () => { d.pcbDrawing.pours[1].count = 99; },
    () => { d.pcbDrawing.pours[0] = {...d.pcbDrawing.pours[0], net: "AGND"}; },
    // Add, remove, and reorder (undeclared)
    () => { d.items.splice(5, 0, {id: "mid-ins", kind: "via", x: 3, y: 4, net: "N2"}); },
    () => { d.items.splice(5, 1); },
    () => { const a = d.items[0], b = d.items[1]; d.items[0] = b; d.items[1] = a; },
  ];
  const realStringify = JSON.stringify;
  let maxSerialisedOnMove = 0;
  for (let i = 0; i < steps.length; i++) {
    const beforeSeq = J.recordedChanges(d, null).seq;
    const before = U.mark(p, {current: "b1"});
    steps[i]();
    U.checkpoint(e.history, e.future, before, "nested-" + i);
    let calls = 0;
    JSON.stringify = function (...a) { calls++; return realStringify.apply(JSON, a); };
    try { J.record(p, undefined); } finally { JSON.stringify = realStringify; }
    if (i === 0) maxSerialisedOnMove = calls;
    states.push(json(p));
    assert.equal(J.hash(), J.hash(true), "step " + i + ": kept hash matches fresh hash");
    const sides = J.recordedSides(d, beforeSeq);
    assert.ok(sides?.sides, "step " + i + ": recordedSides succeeds");
    for (const s of sides.sides) {
      if (s.was !== undefined) assert.equal(typeof s.was, "string", "step " + i + ": recordedSides.was is a JSON string");
      if (s.now !== undefined) assert.equal(typeof s.now, "string", "step " + i + ": recordedSides.now is a JSON string");
    }
  }
  // Undeclared mutation of 1 track on 600+ items must not serialize all unchanged items.
  assert.ok(maxSerialisedOnMove < 20, "undeclared nested track move serialized only " + maxSerialisedOnMove + " values (not 600+)");
  // Verify onlyRecordedItemUpdates reads snapshots accurately.
  const uSeq = J.recordedChanges(d, null).seq;
  const uBefore = U.mark(p, {current: "b1"});
  via.x = 77;
  U.checkpoint(e.history, e.future, uBefore, "via-move");
  J.record(p, undefined);
  assert.equal(J.onlyRecordedItemUpdates(d, uSeq, (a, b) => a.id === via.id && a.x === 0 && b.x === 77), true);
  states.push(json(p));
  // Full undo & redo round trip across all steps.
  for (let k = states.length - 2; k >= 0; k--) { e.go(-1); assert.equal(json(e.project), states[k], "nested undo to " + k); }
  for (let k = 1; k < states.length; k++) { e.go(1); assert.equal(json(e.project), states[k], "nested redo to " + k); }
  assert.ok(J.recordedChanges(d, seq0).ids.has(track.id), "recordedChanges covers undeclared nested track edit");
  U.reset();
}
// ---- Round 1 review regressions: onAuthored splice op[2] strings, empty-string hash sensitivity,
//      undeclared wireStretch sync, throwing getter cleanup, and sheetsymbol non-array entries ----
{
  // 1. onAuthored splice records expose JSON strings in op[2] for both items and library across add/remove/Undo/Redo.
  const p = board(12), d = B(p), e = editor(p);
  J.touch(p); J.sync(p);
  const seenSpliceOps = [];
  const off = U.onAuthored(recs => {
    for (const r of recs) if (r.t === "s") {
      for (const op of [...r.removed, ...r.inserted]) {
        assert.equal(typeof op[2], "string", "onAuthored splice op[2] is a JSON string, never a raw snap");
        seenSpliceOps.push(JSON.parse(op[2]).id);
      }
    }
  });
  try {
    const addedItem = {id: "sp-via", kind: "via", x: 1, y: 2, net: "N1"};
    const addedDef = {id: "sp-def", name: "SpliceDef", pins: [{n: 1}]};
    e.edit(() => { d.items.push(addedItem); p.library.push(addedDef); }, "add item and def");
    J.sync(p);
    e.edit(() => { d.items.pop(); p.library.pop(); }, "remove item and def");
    J.sync(p);
    e.go(-1); e.go(-1); e.go(1); e.go(1);
    assert.ok(seenSpliceOps.includes("sp-via") && seenSpliceOps.includes("sp-def"), "both item and library splice ops materialized cleanly");
  } finally { off(); U.reset(); }

  // 2. Empty-string hash sensitivity across adjacent string fields and nested pinNets.
  const pH = {name: "HashEmpty", library: [], documents: [{id: "b", kind: "pcb", name: "Board", items: [
    {id: "v1", kind: "via", net: "GND", name: "", x: 1, y: 2},
    {id: "u1", kind: "part", def: "r", ref: "R1", x: 3, y: 4, pinNets: {"1": "VCC", "2": ""}}
  ]}]};
  const dH = pH.documents[0];
  J.record(pH);
  const h1 = J.hash(true), bh1 = J.boardHash(dH);
  dH.items[0].net = ""; dH.items[0].name = "GND";
  J.record(pH, {doc: dH, items: [dH.items[0]]});
  const h2 = J.hash(true), bh2 = J.boardHash(dH);
  assert.notEqual(h2, h1, "swapping empty string across adjacent top-level fields changes J.hash()");
  assert.notEqual(bh2, bh1, "swapping empty string across adjacent top-level fields changes J.boardHash()");
  dH.items[1].pinNets["1"] = ""; dH.items[1].pinNets["2"] = "VCC";
  J.record(pH, {doc: dH, items: [dH.items[1]]});
  const h3 = J.hash(true), bh3 = J.boardHash(dH);
  assert.notEqual(h3, h2, "swapping empty string across adjacent pinNets changes J.hash()");
  assert.notEqual(bh3, bh2, "swapping empty string across adjacent pinNets changes J.boardHash()");
  U.reset();

  // 3. Undeclared sync updates wireShadow when transient wireStretch state is cleared without changing points.
  const stretches = new WeakMap();
  const prevWaffle = globalThis.Waffle;
  globalThis.Waffle = {
    ...(prevWaffle || {}),
    wireStretchState: item => stretches.get(item) || null,
    restoreWireStretch: (item, st) => { if (st) stretches.set(item, st); else stretches.delete(item); }
  };
  try {
    const wire = {id: "w-st", kind: "wire", points: [[0, 0], [10, 0]]};
    const pW = {name: "WireStretch", library: [], documents: [{id: "s", kind: "schematic", name: "Sheet", items: [wire]}]};
    const eW = editor(pW);
    stretches.set(wire, {base: [[0, 0], [10, 0]], path: [[0, 0], [5, 5], [10, 0]]});
    J.touch(pW); J.sync(pW);
    // Clear transient stretch state without changing wire.points, then run an undeclared sync.
    stretches.delete(wire);
    J.record(pW, undefined);
    // Now edit wire.points and Undo: Undo must NOT resurrect the cleared stale stretch state.
    eW.edit(() => { wire.points[1][0] = 20; }, "move wire");
    J.sync(pW);
    eW.go(-1);
    assert.equal(stretches.get(wire), undefined, "undeclared sync refreshed wireShadow so Undo does not resurrect cleared wireStretch");
  } finally {
    if (prevWaffle === undefined) delete globalThis.Waffle; else globalThis.Waffle = prevWaffle;
    U.reset();
  }

  // 4. Throwing getter during captureSnap leaves scratch buffers clean for subsequent captures;
  //    sheetsymbol with non-array entries ({}) behaves identically to entries: [] for hierarchyVersion.
  const sym = {id: "ss1", kind: "sheetsymbol", sheet: "c1", name: "Child", entries: []};
  const good = {id: "g1", kind: "via", x: 5, y: 6, net: "N1"};
  const bad = {id: "bad1", kind: "via", get boom() { throw Error("getter-boom"); }};
  const pG = {name: "Guard", library: [], documents: [{id: "s", kind: "schematic", name: "Sheet", items: [sym, good]}]};
  J.record(pG);
  const hv0 = J.hierarchyVersion(pG);
  sym.entries = {};
  J.record(pG, {doc: pG.documents[0], items: [sym]});
  assert.equal(J.hierarchyVersion(pG), hv0, "sheetsymbol entries: {} has no entries, matching entries: []");
  pG.documents[0].items.push(bad);
  assert.throws(() => J.record(pG, undefined), /getter-boom/);
  pG.documents[0].items.pop();
  good.x = 99;
  J.record(pG, undefined);
  assert.equal(J.elementText(pG.documents[0], good, 1), json(good), "scratch buffers stayed clean after a throwing getter");
  U.reset();
}
console.log("PASS undo store: round trips, identity, random sequences, outside changes, derived changes, branches, labels, legacy, budget and compact tables");
