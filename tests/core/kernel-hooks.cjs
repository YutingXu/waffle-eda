"use strict";
// Regression tests for the kernel-level decoupling contracts:
//   - WaffleOrderKeys (shared fractional index for Format 2 and CRDT)
//   - Waffle.registerValidator (rules, signals, boardShape) & structural guards
//   - Waffle.provideRegionShape (transformItem, moveItem, pcbMirror.region with and without provider)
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

// ---- 1. WaffleOrderKeys -------------------------------------------------------------------------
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
  assert.throws(() => K.between("M", "M"), RangeError, "equal bounds throw instead of looping");
  assert.throws(() => K.between("Z", "A"), RangeError, "reversed bounds throw instead of looping");
  require("../../app/kernel/collab/collab-crdt.js");
  assert.equal(WaffleCollabCRDT.between, K.between);
  assert.equal(WaffleCollabCRDT.spread, K.spread);
}

// ---- 2. Structural validation guards hold even before upper validators load ---------------------
{
  const badRules = validProject(); badRules.rules = 42;
  assert.throws(() => A.validate(badRules), /Invalid Waffle editor model/);
  const badSignals = validProject(); badSignals.signals = "nope";
  assert.throws(() => A.validate(badSignals), /Invalid Waffle editor model/);
  const badShapeKind = validProject(); badShapeKind.documents[0].boardShape = {version: 1};
  assert.throws(() => A.validate(badShapeKind), /Invalid Waffle editor model/);
}

// ---- 3. pcbMirror.region unloaded fallback vs registered WaffleBoardShape provider --------------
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
  // Before board-shape-core loads: contour and cutouts still mirror; sig and cutoutRegions are omitted.
  const withoutProvider = A.pcbMirror.shape({kind: "polygon", layer: "Top", points: rect, regionShape: sampleRegion}).regionShape;
  assert.deepEqual(withoutProvider.contour[0], {kind: "line", a: [-0, 0], b: [-10, 0]});
  assert.equal(withoutProvider.contour[1].ccw, true, "arc sense reverses when mirrored");
  assert.deepEqual(withoutProvider.cutouts[0][0], {kind: "line", a: [-2, 2], b: [-4, 2]});
  assert.equal(withoutProvider.sig, undefined, "unloaded fallback skips sig re-signing");
  assert.equal(withoutProvider.cutoutRegions, undefined, "unloaded fallback omits cutoutRegions");

  // Load board-shape-core (registers both regionShape provider and boardShape document validator).
  require("../../app/kernel/geometry/board-shape-core.js");
  const S = WaffleBoardShape;
  const liveRegion = {
    version: 1,
    contour: [
      {kind: "line", a: [0, 0], b: [10, 0]},
      {kind: "line", a: [10, 0], b: [10, 6]},
      {kind: "line", a: [10, 6], b: [0, 6]},
      {kind: "line", a: [0, 6], b: [0, 0]}
    ],
    cutouts: [],
    sig: S.signature(rect)
  };
  const mirroredShape = A.pcbMirror.shape({kind: "polygon", layer: "Top", points: rect, regionShape: liveRegion});
  assert.equal(mirroredShape.regionShape.sig, S.signature(mirroredShape.points), "loaded provider updates matching signature");
  const moved = {id: "p1", kind: "polygon", layer: "Top", points: rect, regionShape: liveRegion};
  A.moveItem(moved, 5, -2);
  assert.deepEqual(moved.regionShape.contour[0], {kind: "line", a: [5, -2], b: [15, -2]});
  assert.equal(moved.regionShape.sig, S.signature(moved.points));
  const transformed = A.transformItem({id: "p2", kind: "polygon", layer: "Top", points: rect, regionShape: liveRegion}, A.boardTransform([0, 0], [3, 4], 0, false));
  assert.deepEqual(transformed.regionShape.contour[0], {kind: "line", a: [3, 4], b: [13, 4]});
  assert.equal(transformed.regionShape.sig, S.signature(transformed.points));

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
  const badRuleBook = validProject();
  badRuleBook.rules = {version: 999, list: []};
  assert.throws(() => A.validate(badRuleBook), /Invalid Waffle editor model/);
  // Custom validator idempotence & removal.
  let calls = 0;
  A.registerValidator("test-custom", {project() { calls++; }});
  A.registerValidator("test-custom", {project() { calls += 10; }});
  A.validate(validProject());
  assert.equal(calls, 10, "re-registering the same validator id replaces instead of duplicating");
  A.registerValidator("test-custom", null);
  A.validate(validProject());
  assert.equal(calls, 10, "clearing a validator stops future invocations");
}

// ---- 5. Waffle.sheetSubtree, WaffleHierarchy.subtree, and WaffleNoteFields sheetInstances -------
{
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
  const proj = {format: "atrium", version: 1, name: "Hier", library: [], documents: [sRoot, sA, sB, sShared, sOther, board]};

  // Works even before WaffleHierarchy loads.
  const sub = A.sheetSubtree(proj, [sRoot.id]);
  assert.deepEqual([...sub].sort(), [sRoot.id, sA.id, sB.id, sShared.id].sort());
  assert.deepEqual([...A.boardSheets(proj, board)].sort(), [sRoot.id, sA.id, sB.id, sShared.id].sort());

  // Cycle terminates cleanly.
  sShared.items.push({id: "sym-loop", kind: "sheetsymbol", name: "Back", sheet: sA.id, x: 0, y: 0, w: 10, h: 10, entries: []});
  assert.deepEqual([...A.sheetSubtree(proj, [sA.id])].sort(), [sA.id, sShared.id].sort());
  sShared.items.pop();

  require("../../app/kernel/model/hierarchy.js");
  assert.deepEqual([...WaffleHierarchy.subtree(proj, [sRoot.id])].sort(), [...sub].sort());
  assert.ok(A.sheetInstances(), "hierarchy registers sheetInstances provider on Waffle");

  require("../../app/kernel/records/note-fields.js");
  const prev = A.provideSheetInstances(null);
  try {
    assert.equal(A.sheetInstances(), null);
  } finally {
    A.provideSheetInstances(prev);
  }
}

// ---- 6. WaffleJournal.create({pours}) DI --------------------------------------------------------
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
}

console.log("PASS kernel-hooks: order keys, validators, regionShape, sheetSubtree, sheetInstances, journal pours DI");
