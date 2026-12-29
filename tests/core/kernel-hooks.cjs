"use strict";
// Regression tests for the kernel-level decoupling contracts:
//   - WaffleOrderKeys (shared fractional index for Format 2 and CRDT)
//   - Waffle.registerValidator (rules, signals, boardShape) & structural guards
//   - Waffle.provideRegionShape (transformItem, moveItem, pcbMirror.shape with and without provider)
//   - Waffle.sheetSubtree / WaffleHierarchy.subtree & scopeSheets
//   - Waffle.provideSheetInstances / WaffleNoteFields occurrences
//   - WaffleJournal.create({pours}) & WaffleUndoStore.scheduler
const assert = require("node:assert/strict");
require("../../app/shared/encoding-crypto/order-keys.js");
require("../../app/kernel/model/model.js");

const A = Waffle;
const validProject = () => ({
  format: "atrium",
  version: 1,
  name: "Kernel Hooks",
  library: [],
  documents: [A.sheet("schematic", "Root"), A.sheet("pcb", "Board")]
});

// ---- 1. WaffleOrderKeys (CRDT & Format 2) -------------------------------------------------------
{
  const K = WaffleOrderKeys;
  const keys = K.spread(50);
  assert.equal(keys.length, 50);
  for (let i = 0; i < keys.length; i++) {
    assert.match(keys[i], /^[0-9A-Za-z]*[1-9A-Za-z]$/, "spread key never ends in 0");
    if (i > 0) assert.ok(keys[i - 1] < keys[i], "spread keys are strictly increasing");
  }
  const mid = K.between(keys[10], keys[11]);
  assert.ok(keys[10] < mid && mid < keys[11], "between sits strictly inside bounds");
  const head = K.between("", keys[0]);
  assert.ok(head < keys[0], "between from start precedes first key");
  const tail = K.between(keys.at(-1), null);
  assert.ok(keys.at(-1) < tail, "between to end follows last key");
  // Equal, trailing-zero, single-char and multi-char reversed bounds, and invalid base-62 chars must throw.
  for (const [a, b] of [["M", "M"], ["A", "A0"], ["Z", "A"], ["b", "a9"], ["b", "a1"], ["ba", "ab"], ["Z", "A1"], ["!", "1"], ["!", "0"], ["~", null], ["z~", null]]) {
    assert.throws(() => K.between(a, b), RangeError, "invalid bounds (" + JSON.stringify(a) + ", " + JSON.stringify(b) + ") throw RangeError");
  }
  require("../../app/packages/collab-ui/collab-crdt.js");
  assert.equal(WaffleCollabCRDT.between, K.between);
  assert.equal(WaffleCollabCRDT.spread, K.spread);

  // Format 2 consumes WaffleOrderKeys to assign strictly increasing order keys.
  require("../../app/shared/encoding-crypto/sha256.js");
  require("../../app/kernel/format2/source-file.js");
  require("../../app/kernel/format2/format-2-codec.js");
  require("../../app/kernel/format2/format-2-units.js");
  require("../../app/kernel/format2/format-2-values.js");
  require("../../app/kernel/format2/format-2-model.js");
  const p = validProject();
  p.documents[1].items.push(
    {id: "t1", kind: "track", layer: "Top", width: .2, points: [[0, 0], [5, 0]]},
    {id: "t2", kind: "track", layer: "Top", width: .2, points: [[5, 0], [10, 0]]}
  );
  const saved = WaffleFormat2Model.fromEditor(p);
  const pcbFile = saved.files.find(f => f.path.endsWith(".wpcb")).file;
  const trackOrders = [...pcbFile.records()].filter(r => r.kind === "track").map(r => r.order);
  assert.deepEqual(trackOrders, K.spread(2), "format-2-model uses WaffleOrderKeys.spread for initial item order");
}

// ---- 2. Structural validation guards hold even before upper validators load ---------------------
{
  const badRules = validProject(); badRules.rules = 42;
  assert.throws(() => A.validate(badRules), /Invalid Waffle editor model/);
  const badSignals = validProject(); badSignals.signals = "nope";
  assert.throws(() => A.validate(badSignals), /Invalid Waffle editor model/);
  const badShapeKind = validProject(); badShapeKind.documents[0].boardShape = {version: 1};
  assert.throws(() => A.validate(badShapeKind), /Invalid Waffle editor model/);
  const badShapeType = validProject(); badShapeType.documents[1].boardShape = 42;
  assert.throws(() => A.validate(badShapeType), /Invalid Waffle editor model/);
}

// ---- 3. provideRegionShape: unloaded fallback & loaded provider (including cutoutRegions) -------
{
  const rect = [[0, 0], [10, 0], [10, 6], [0, 6]];
  const sampleRegion = {
    version: 1,
    contour: [
      {kind: "line", a: [0, 0], b: [10, 0]},
      {kind: "arc", c: [10, 3], r: 3, start: 90, end: 270, ccw: false}
    ],
    cutouts: [[{kind: "line", a: [2, 2], b: [4, 2]}]],
    sig: "stale-sig",
    cutoutRegions: {0: {version: 1, contour: [{kind: "line", a: [2, 2], b: [4, 2]}], cutouts: [], sig: "cut"}}
  };
  // Before board-shape-core loads: contour and cutouts still mirror; sig and cutoutRegions are omitted;
  // moveItem and transformItem move/transform points cleanly without crashing.
  const withoutProvider = A.pcbMirror.shape({kind: "polygon", layer: "Top", points: rect, regionShape: sampleRegion}).regionShape;
  assert.deepEqual(withoutProvider.contour[0], {kind: "line", a: [-0, 0], b: [-10, 0]});
  assert.equal(withoutProvider.contour[1].ccw, true, "arc sense reverses when mirrored");
  assert.deepEqual(withoutProvider.cutouts[0][0], {kind: "line", a: [-2, 2], b: [-4, 2]});
  assert.equal(withoutProvider.sig, undefined, "unloaded fallback skips sig re-signing");
  assert.equal(withoutProvider.cutoutRegions, undefined, "unloaded fallback omits cutoutRegions");
  const movedUnloaded = {id: "mu", kind: "polygon", layer: "Top", points: rect.map(p => [...p]), regionShape: sampleRegion};
  A.moveItem(movedUnloaded, 2, 3);
  assert.deepEqual(movedUnloaded.points[0], [2, 3]);
  const transformedUnloaded = A.transformItem({id: "tu", kind: "polygon", layer: "Top", points: rect, regionShape: sampleRegion}, A.boardTransform([0, 0], [1, 2], 0, false));
  assert.deepEqual(transformedUnloaded.points[0], [1, 2]);

  // Load board-shape-core (registers both regionShape provider and boardShape document validator).
  require("../../app/kernel/geometry/board-shape-core.js");
  const S = WaffleBoardShape;
  const cutoutLoop = [
    {kind: "line", a: [2, 2], b: [4, 2]},
    {kind: "line", a: [4, 2], b: [4, 4]},
    {kind: "line", a: [4, 4], b: [2, 4]},
    {kind: "line", a: [2, 4], b: [2, 2]}
  ];
  const liveRegion = {
    version: 1,
    contour: [
      {kind: "line", a: [0, 0], b: [10, 0]},
      {kind: "line", a: [10, 0], b: [10, 6]},
      {kind: "line", a: [10, 6], b: [0, 6]},
      {kind: "line", a: [0, 6], b: [0, 0]}
    ],
    cutouts: [cutoutLoop],
    cutoutRegions: {0: {version: 1, contour: cutoutLoop, cutouts: [], sig: S.signature(S.flattenContour(cutoutLoop))}},
    sig: S.signature(rect)
  };
  const mirroredShape = A.pcbMirror.shape({kind: "polygon", layer: "Top", points: rect, regionShape: liveRegion});
  assert.equal(mirroredShape.regionShape.sig, S.signature(mirroredShape.points), "loaded provider updates matching signature");
  assert.ok(mirroredShape.regionShape.cutoutRegions?.[0], "loaded provider maps cutoutRegions on mirror");
  const moved = {id: "p1", kind: "polygon", layer: "Top", points: rect, regionShape: liveRegion};
  A.moveItem(moved, 5, -2);
  assert.deepEqual(moved.regionShape.contour[0], {kind: "line", a: [5, -2], b: [15, -2]});
  assert.equal(moved.regionShape.sig, S.signature(moved.points));
  assert.deepEqual(moved.regionShape.cutoutRegions[0].contour[0], {kind: "line", a: [7, 0], b: [9, 0]});
  const transformed = A.transformItem({id: "p2", kind: "polygon", layer: "Top", points: rect, regionShape: liveRegion}, A.boardTransform([0, 0], [3, 4], 0, false));
  assert.deepEqual(transformed.regionShape.contour[0], {kind: "line", a: [3, 4], b: [13, 4]});
  assert.deepEqual(transformed.regionShape.cutoutRegions[0].contour[0], {kind: "line", a: [5, 6], b: [7, 6]});
  // provideRegionShape returns previous provider and can be cleared/restored.
  const prevRegionProvider = A.provideRegionShape(null);
  assert.ok(prevRegionProvider && typeof prevRegionProvider.regionOf === "function");
  assert.equal(A.pcbMirror.shape({kind: "polygon", layer: "Top", points: rect, regionShape: liveRegion}).regionShape.sig, undefined);
  assert.equal(A.provideRegionShape(prevRegionProvider), null);

  // Document validator catches invalid boardShape with model's error.
  const badBoardShape = validProject();
  badBoardShape.documents[1].boardShape = {version: 99, contour: []};
  assert.throws(() => A.validate(badBoardShape), /Invalid Waffle editor model/);
}

// ---- 4. Registered validators for signals and project-rules -------------------------------------
{
  require("../../app/kernel/model/signals.js");
  require("../../app/packages/drc/rules.js");
  require("../../app/kernel/records/project-rules.js");
  const badSigStore = validProject();
  badSigStore.signals = {version: 1, signals: "not-an-array"};
  assert.throws(() => A.validate(badSigStore), /Invalid Waffle editor model/);
  const okProj = validProject();
  A.validate(okProj);
  assert.equal(WaffleSignals.projectOf(okProj.documents[1]), okProj, "normalize attaches board to project via signals validator");
  // Rejected validation must NOT poison WaffleSignals.projectOf(board) with the rejected wrapper object.
  const rejectedWithLiveBoard = {...okProj, rules: {version: 999, list: []}};
  assert.throws(() => A.validate(rejectedWithLiveBoard), /Invalid Waffle editor model/);
  assert.equal(WaffleSignals.projectOf(okProj.documents[1]), okProj, "rejected project leaves live board owner intact");
  // Custom validator idempotence, return-previous, empty-id guard, & removal.
  assert.throws(() => A.registerValidator("", {}), /non-empty string/);
  let calls = 0;
  const firstHook = {project() { calls++; }};
  const secondHook = {project() { calls += 10; }};
  assert.equal(A.registerValidator("test-custom", firstHook), null);
  assert.equal(A.registerValidator("test-custom", secondHook), firstHook);
  A.validate(validProject());
  assert.equal(calls, 10, "re-registering the same validator id replaces instead of duplicating");
  assert.equal(A.registerValidator("test-custom", null), secondHook);
  A.validate(validProject());
  assert.equal(calls, 10, "clearing a validator stops future invocations");
}

// ---- 5. Waffle.sheetSubtree, WaffleHierarchy.subtree, scopeSheets & WaffleNoteFields ------------
{
  require("../../app/packages/schematic-authoring/sch-objects.js");
  const sRoot = A.sheet("schematic", "Root");
  const sA = A.sheet("schematic", "Child A");
  const sB = A.sheet("schematic", "Child B");
  const sShared = A.sheet("schematic", "Shared");
  const sOther = A.sheet("schematic", "Other");
  sRoot.items.push(
    {id: "sym1", kind: "sheetsymbol", name: "A", sheet: sA.id, x: 0, y: 0, w: 10, h: 10, entries: []},
    {id: "sym2", kind: "sheetsymbol", name: "B", sheet: sB.id, x: 20, y: 0, w: 10, h: 10, entries: []}
  );
  sA.items.push({id: "sym3", kind: "sheetsymbol", name: "S1", sheet: sShared.id, x: 0, y: 0, w: 10, h: 10, entries: []});
  sB.items.push({id: "sym4", kind: "sheetsymbol", name: "S2", sheet: sShared.id, x: 0, y: 0, w: 10, h: 10, entries: []});
  const board = A.sheet("pcb", "Board");
  board.sync = {scope: [sRoot.id]};
  const otherBoard = A.sheet("pcb", "Other Board");
  const proj = {format: "atrium", version: 1, name: "Hier", library: [], documents: [sRoot, sA, sB, sShared, sOther, board, otherBoard]};

  // Works even before WaffleHierarchy loads; filters missing/non-schematic IDs; wildcard scope excludes claimed subtrees.
  const sub = A.sheetSubtree(proj, [sRoot.id, "missing-id", board.id]);
  assert.deepEqual([...sub].sort(), [sRoot.id, sA.id, sB.id, sShared.id].sort());
  assert.deepEqual([...A.boardSheets(proj, board)].sort(), [sRoot.id, sA.id, sB.id, sShared.id].sort());
  assert.deepEqual([...A.scopeSheets(proj, "*", otherBoard)], [sOther.id], "wildcard scope excludes sheets claimed by another board");

  // Cycle terminates cleanly.
  sShared.items.push({id: "sym-loop", kind: "sheetsymbol", name: "Back", sheet: sA.id, x: 0, y: 0, w: 10, h: 10, entries: []});
  assert.deepEqual([...A.sheetSubtree(proj, [sA.id])].sort(), [sA.id, sShared.id].sort());
  sShared.items.pop();

  require("../../app/kernel/model/hierarchy.js");
  assert.deepEqual([...WaffleHierarchy.subtree(proj, [sRoot.id])].sort(), [...sub].sort());
  assert.ok(A.sheetInstances(), "hierarchy registers sheetInstances provider on Waffle");

  // Real consumer check: WaffleNoteFields resolves repeated-sheet occurrences via Waffle.sheetInstances().
  require("../../app/kernel/records/note-fields.js");
  const top = A.sheet("schematic", "Top");
  const child = A.sheet("schematic", "Stage");
  child.items.push({id: "r1", kind: "part", ref: "R1", value: "10k", def: "res", x: 0, y: 0});
  top.items.push(WaffleSchObjects.make("sheetsymbol", [20, 10], {sheet: child.id, name: "Repeat(CH,1,2)"}));
  const noteProj = {format: "atrium", version: 1, name: "NoteHier", library: [], documents: [top, child]};
  const amb = WaffleNoteFields.resolve(noteProj, top, "R1.Value");
  assert.equal(amb.code, "ambiguous", "repeated sheet produces ambiguous candidates via sheetInstances");
  assert.equal(amb.candidates.length, 2);
  const picked = amb.candidates[1];
  assert.equal(WaffleNoteFields.resolve(noteProj, top, "R1.Value", picked.binding).raw, "10k");
  // Published hierarchy uses peek() path too.
  WaffleHierarchy.publish(noteProj, WaffleHierarchy.compile(noteProj));
  assert.equal(WaffleNoteFields.resolve(noteProj, top, "R1.Value", picked.binding).raw, "10k");
  WaffleHierarchy.invalidatePublished(noteProj);
  // Without sheetInstances provider, note-fields degrades cleanly without throwing.
  const prevInst = A.provideSheetInstances(null);
  try {
    assert.equal(A.sheetInstances(), null);
    assert.ok(WaffleNoteFields.resolve(noteProj, top, "R1.Value", picked.binding).broken);
  } finally {
    A.provideSheetInstances(prevInst);
  }
}

// ---- 6. WaffleJournal.create({pours}) DI & unloaded fallback ------------------------------------
{
  require("../../app/kernel/journal/fixed-journal.js");
  require("../../app/kernel/journal/journal.js");
  const seen = {held: 0, sizes: 0};
  const runToken = {__mockRun: true, bytes: 128};
  const copperToken = {__mockCopper: true, run: runToken};
  const mockPours = {
    heldFields: e => e && e._copper ? {data: true} : null,
    copperOf: e => e._copper,
    isCopper: x => x === copperToken,
    withCopper: (o, x, k) => { o._copper = x; o[k] = "restored"; },
    copperRunSizes: (c, visit) => { seen.sizes++; if (c === copperToken) visit(c.run, c.run.bytes); }
  };
  const j = WaffleJournal.create({pours: () => { seen.held++; return mockPours; }});
  const doc = {id: "d1", kind: "pcb", items: [], pcbDrawing: {pours: [{polygon: "p1", layer: "Top", _copper: copperToken, data: "raw"}]}};
  const p = {id: "proj", library: [], documents: [doc]};
  j.sync(p);
  assert.ok(seen.held > 0, "journal reads pour engine through injected host.pours");
  const sizes = [];
  j.pourSizes(copperToken, (run, bytes) => sizes.push([run, bytes]));
  assert.equal(seen.sizes, 1);
  assert.deepEqual(sizes, [[runToken, 128]]);
  // Unloaded fallback: create() without pours still records plain text pour regions cleanly.
  const plainJ = WaffleJournal.create();
  plainJ.sync({id: "proj2", library: [], documents: [{id: "d2", kind: "pcb", items: [], pcbDrawing: {pours: [{polygon: "p1", layer: "Top", data: "abc"}]}}]});
  assert.ok(plainJ.node(), "journal without pours still captures plain pour regions");
}

// ---- 7. WaffleUndoStore.scheduler: touch, recording() cancel, 0-handle, sync callback, swap -----
{
  require("../../app/kernel/transactions/undo-store.js");
  const U = WaffleUndoStore, J = WaffleJournal;
  const jobsA = new Map(), jobsB = new Map(), cancelledA = [];
  let seqA = -1; // starts at 0 to verify 0-based handles
  const schedA = {idle(fn, opts) { const id = ++seqA; jobsA.set(id, {fn, opts}); return id; }, cancel(id) { cancelledA.push(id); jobsA.delete(id); }};
  const schedB = {idle(fn, opts) { jobsB.set(1, {fn, opts}); return 1; }, cancel(id) { jobsB.delete(id); }};
  const prev = U.scheduler(schedA);
  try {
    assert.equal(U.scheduler(), schedA, "scheduler() with no args reads current scheduler without mutating");
    U.reset();
    const doc = {id: "d1", kind: "pcb", items: [{id: "t1", kind: "track", layer: "Top", width: .2, points: [[0, 0], [1, 0]]}]};
    const p = {id: "p-sched", library: [], documents: [doc]};
    U.mark(p);
    // Warm-up took handle 0; drain it so we isolate touch().
    assert.ok(jobsA.has(0), "0-based scheduler handle is tracked");
    jobsA.get(0).fn({didTimeout: true, timeRemaining: () => 0});
    jobsA.delete(0);

    // J.touch schedules recordSoon on schedA; swapping to schedB and calling J.sync cancels on schedA.
    doc.items[0].width = .3;
    J.touch(p);
    assert.equal(jobsA.size, 1, "J.touch queues idle recording on active scheduler");
    const [[touchId, touchJob]] = jobsA.entries();
    assert.equal(touchJob.opts?.timeout, 400);
    U.scheduler(schedB);
    J.sync(p);
    assert.equal(jobsA.size, 0, "J.sync recording() cancels pending touchIdle on originating scheduler");
    assert.ok(cancelledA.includes(touchId));

    // Normal idle firing records waiting changes without spuriously calling cancel().
    cancelledA.length = 0;
    U.scheduler(schedA);
    doc.items[0].width = .4;
    J.touch(p);
    const [[fireId, fireJob]] = jobsA.entries();
    jobsA.delete(fireId);
    fireJob.fn();
    assert.equal(cancelledA.length, 0, "normal idle callback firing does not redundantly cancel itself");
    assert.equal(J.unrecorded(), false, "idle callback records waiting edit");

    // Synchronous idle() callback does not leave stale timers or handles behind.
    let syncCancelled = 0;
    U.scheduler({idle(fn) { fn({timeRemaining: () => 50}); return 0; }, cancel() { syncCancelled++; }});
    U.reset();
    U.mark(p);
    doc.items[0].width = .5;
    J.touch(p);
    assert.equal(J.unrecorded(), false, "synchronous idle scheduler records immediately");
    U.reset();
    assert.equal(syncCancelled, 0, "synchronous idle completion leaves no stale handle to cancel on reset");

    // Invalid scheduler normalizes to null.
    U.scheduler({});
    assert.equal(U.scheduler(), null);
  } finally {
    U.reset();
    U.scheduler(prev);
  }
}

// ---- 8. WaffleAPICalls Level-7 registry (methods, namespaces, fields, placeable, tx hosts, prepares)
require("../support/async-suite.cjs")(async () => {
  require("../../app/kernel/transactions/proposal.js");
  require("../../app/kernel/runtime/api-calls.js");
  require("../../app/kernel/runtime/atrium-api.js");
  const C = WaffleAPICalls, API = WaffleAPI;

  // 8a. Permission check precedes unavailability for optional methods when unregistered; invalid options rejected.
  const noRead = API.headless(validProject(), {extension: {id: "noperm", permissions: {}}});
  for (const method of ["slides.list", "slides.render", "simulation.fieldSolve"]) {
    assert.throws(() => noRead.call(method, method === "slides.render" ? ["s1"] : [{}]), /read:project/, method + " enforces read:project even when unregistered");
  }
  const withRead = API.headless(validProject(), {extension: {id: "reader", permissions: {"read:project": true}}});
  assert.throws(() => withRead.call({toString: () => "project.info"}, []), /Unknown API method/, "non-string method name is rejected");
  assert.throws(() => withRead.call("slides.list", ["bad"]), /options object/, "unregistered slides.list validates options");
  assert.throws(() => withRead.call("slides.list", [{ids: 123}]), /ids must be an array/, "unregistered slides.list validates ids");
  assert.deepEqual(withRead.call("slides.list", [{}]), {projectId: null, projectName: "Kernel Hooks", slides: []}, "unregistered slides.list returns empty list when project has no slides");
  const withSlides = validProject();
  withSlides.slides = [{id: "s1", name: "Deck", aspect: "16:9", notes: "", source: {kind: "frame", documentId: withSlides.documents[0].id, frameId: "f1"}}];
  const slidesReader = API.headless(withSlides, {extension: {id: "reader", permissions: {"read:project": true}}});
  assert.throws(() => slidesReader.call("slides.list", [{}]), /unavailable/i, "unregistered slides.list reports unavailable when project has slides");
  assert.throws(() => withRead.call("slides.render", ["s1"]), /unavailable/i, "unregistered slides.render reports unavailable when permitted");
  assert.throws(() => withRead.call("simulation.fieldSolve", [{}]), /unavailable/i, "unregistered fieldSolve reports unavailable when permitted");

  // 8b. registerMethod validation, dynamic dispatch, permissionOf, describe(), replace-returns-previous, and clear.
  assert.throws(() => C.registerMethod("bad.method", {run: () => 1}), /explicit permission/, "registerMethod rejects omitted permission");
  assert.throws(() => C.registerMethod("bad.method", {permission: "", run: () => 1}), /explicit permission/, "registerMethod rejects empty permission");
  assert.throws(() => C.registerMethod("bad.method", {permission: "read:project"}), /run function/, "registerMethod rejects missing run");
  const prevSlides = C.registerMethod("slides.list", {permission: "read:project", run: (ctx, opts) => ({ok: true, proj: ctx.project().name, opts})});
  const prevExtra = C.registerMethod("custom.probe", {permission: "edit", run: () => 1});
  try {
    assert.equal(prevSlides, null);
    assert.equal(withRead.permissionOf("custom.probe"), "edit", "permissionOf reads registered methods dynamically");
    assert.ok(API.describe().some(d => d.method === "custom.probe" && d.permission === "edit"), "describe() includes dynamically registered methods");
    assert.deepEqual(withRead.call("slides.list", [{ids: ["a"]}]), {ok: true, proj: "Kernel Hooks", opts: {ids: ["a"]}});
    assert.throws(() => noRead.call("slides.list", [{}]), /read:project/, "registered method still enforces its declared permission");
  } finally {
    C.registerMethod("slides.list", prevSlides);
    C.registerMethod("custom.probe", prevExtra);
  }
  assert.throws(() => slidesReader.call("slides.list", [{}]), /unavailable/i, "clearing registered method restores fallback");

  // 8c. registerCommandNamespace reserve, longest-prefix match, list, execute, and reserve-only safety.
  const prevNs = C.registerCommandNamespace("custom.", {
    reservedMessage: "Custom namespace is reserved.",
    list: () => [{id: "custom.ping", title: "Ping", owner: "waffle"}],
    execute: (id, args) => ({id, args})
  });
  const prevSub = C.registerCommandNamespace("custom.sub.", {reservedMessage: "Sub-namespace is reserved."});
  try {
    const cmdApi = API.headless(validProject(), {extension: {id: "ext", permissions: {"read:project": true, "ui:command": true}}});
    assert.throws(() => cmdApi.call("commands.register", ["custom.mine", {}]), /Custom namespace is reserved/);
    assert.throws(() => cmdApi.call("commands.register", ["custom.sub.mine", {}]), /Sub-namespace is reserved/, "longest prefix matches first");
    assert.ok(cmdApi.call("commands.list", []).some(c => c.id === "custom.ping"), "reserve-only namespace without list does not break commands.list");
    assert.deepEqual(cmdApi.call("commands.execute", ["custom.ping", [1, 2]]), {id: "custom.ping", args: [1, 2]});
  } finally {
    C.registerCommandNamespace("custom.sub.", prevSub);
    C.registerCommandNamespace("custom.", prevNs);
  }

  // 8d. registerPlaceableCheck blocks matching defs AND preserves built-in obsolete guard alongside other checks.
  const pPlace = validProject();
  pPlace.library.push(
    {id: "def-obs", name: "OldPart", prefix: "U", symbol: {pins: [], shapes: []}, obsoleteTest: true},
    {id: "def-state-obs", name: "StateObs", prefix: "U", state: "obsolete", symbol: {pins: [], shapes: []}}
  );
  const prevCheck = C.registerPlaceableCheck("test-obsolete", def => def?.obsoleteTest ? "OldPart cannot be placed." : null);
  try {
    const editApi = API.headless(pPlace, {extension: {id: "editor", permissions: {"read:project": true, "write:edits": true}}});
    assert.throws(() => editApi.api.transaction("Place obsolete", tx => {
      tx.add({kind: "part", def: "def-obs", ref: "U1", x: 0, y: 0}, {doc: pPlace.documents[0].id});
    }), /OldPart cannot be placed/);
    assert.throws(() => editApi.api.transaction("Place state obsolete", tx => {
      tx.add({kind: "part", def: "def-state-obs", ref: "U2", x: 0, y: 0}, {doc: pPlace.documents[0].id});
    }), /marked obsolete/, "built-in obsolete guard still runs when another placeable check is registered");
  } finally {
    C.registerPlaceableCheck("test-obsolete", prevCheck);
  }

  // 8e. registerDocumentField + registerPrepare run inside transactions; routingLayers uses Host slot.
  let preparedCount = 0;
  const prevField = C.registerDocumentField("sheet", (doc, value) => { doc.sheet = {size: value.size}; });
  const prevPrep = C.registerPrepare("transaction", "test-prep", () => async () => { preparedCount++; });
  const prevRouting = WaffleKernelHost.provide("routingLayers", () => ["Top", "Inner 1", "Inner 2", "Bottom"]);
  try {
    const pEdit = validProject();
    const editApi = API.headless(pEdit, {extension: {id: "editor", permissions: {"read:project": true, "write:edits": true}}});
    assert.deepEqual(editApi.api.layers.list().copper, ["Top", "Inner 1", "Inner 2", "Bottom"], "headless layers.list reads Host routingLayers");
    const res = await editApi.api.transaction("Set sheet", tx => {
      tx.setDocument(pEdit.documents[0].id, {sheet: {size: "A4"}});
    });
    assert.equal(res.applied, 1);
    assert.equal(preparedCount, 1);
    assert.deepEqual(pEdit.documents[0].sheet, {size: "A4"});
  } finally {
    WaffleKernelHost.provide("routingLayers", prevRouting);
    C.registerDocumentField("sheet", prevField);
    C.registerPrepare("transaction", "test-prep", prevPrep);
  }

  // 8f. provideTransactionHost returns previous and clears cleanly.
  const fakeHost = {ping: () => 1};
  const prevTx = C.provideTransactionHost("test-tx", fakeHost);
  try {
    assert.equal(prevTx, null);
    assert.equal(C.transactionHost("test-tx"), fakeHost);
    assert.equal(C.provideTransactionHost("test-tx", null), fakeHost);
    assert.equal(C.transactionHost("test-tx"), null);
  } finally {
    C.provideTransactionHost("test-tx", prevTx);
  }

  console.log("PASS kernel-hooks: order keys, validators, regionShape, sheetSubtree, sheetInstances, journal pours DI, undo scheduler, api-calls registry");
});
