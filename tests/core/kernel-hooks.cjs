"use strict";
// Kernel-level decoupling contracts: OrderKeys, validators, regionShape, sheetSubtree/NoteFields,
// WaffleJournal pours DI, WaffleUndoStore.scheduler & WaffleAPICalls Level-7 registry.
const {assert, load, throwsAll, validProject, withSlot, permHost, track, rect} = require("../support/kernel-test.cjs");
load("order-keys", "model");
const A = Waffle, mkProj = () => validProject("Kernel Hooks"), eq = assert.deepEqual;
{ // 1. WaffleOrderKeys & structural guards
  const K = WaffleOrderKeys, keys = K.spread(50); assert.equal(keys.length, 50);
  keys.forEach((k, i) => { assert.match(k, /^[0-9A-Za-z]*[1-9A-Za-z]$/); if (i) assert.ok(keys[i - 1] < k); });
  const mid = K.between(keys[10], keys[11]);
  assert.ok(keys[10] < mid && mid < keys[11] && K.between("", keys[0]) < keys[0] && keys.at(-1) < K.between(keys.at(-1), null));
  for (const [a, b] of [["M", "M"], ["A", "A0"], ["Z", "A"], ["b", "a9"], ["b", "a1"], ["ba", "ab"], ["Z", "A1"], ["!", "1"], ["!", "0"], ["~", null], ["z~", null]])
    assert.throws(() => K.between(a, b), RangeError);
  load("collab-crdt", "sha256", "source-file", "format-2-codec", "format-2-units", "format-2-values", "format-2-model");
  eq([WaffleCollabCRDT.between, WaffleCollabCRDT.spread], [K.between, K.spread]);
  const p = mkProj(); p.documents[1].items.push(track("t1", [[0, 0], [5, 0]]), track("t2", [[5, 0], [10, 0]]));
  eq([...WaffleFormat2Model.fromEditor(p).files.find(f => f.path.endsWith(".wpcb")).file.records()].filter(r => r.kind === "track").map(r => r.order), K.spread(2));
  for (const spoil of [q => { q.rules = 42; }, q => { q.signals = "nope"; }, q => { q.documents[0].boardShape = {version: 1}; }, q => { q.documents[1].boardShape = 42; }]) {
    const q = mkProj(); spoil(q); assert.throws(() => A.validate(q), /Invalid Waffle editor model/);
  }
}
{ // 2. provideRegionShape & registered validators (signals, project-rules)
  const r = rect(0, 0, 10, 6), line = (a, b) => ({kind: "line", a, b}), poly = (id, regionShape, pts = r) => ({...(id && {id}), kind: "polygon", layer: "Top", points: pts, regionShape});
  const sample = {version: 1, contour: [line([0, 0], [10, 0]), {kind: "arc", c: [10, 3], r: 3, start: 90, end: 270, ccw: false}],
    cutouts: [[line([2, 2], [4, 2])]], sig: "stale-sig", cutoutRegions: {0: {version: 1, contour: [line([2, 2], [4, 2])], cutouts: [], sig: "cut"}}};
  const un = A.pcbMirror.shape(poly(null, sample)).regionShape, mu = poly("mu", sample, r.map(p => [...p])); A.moveItem(mu, 2, 3);
  eq([un.contour[0], un.contour[1].ccw, un.cutouts[0][0], un.sig, un.cutoutRegions, mu.points[0], A.transformItem(poly("tu", sample), A.boardTransform([0, 0], [1, 2], 0, false)).points[0]],
    [line([-0, 0], [-10, 0]), true, line([-2, 2], [-4, 2]), undefined, undefined, [2, 3], [1, 2]]);
  load("board-shape-core"); const S = WaffleBoardShape, loop = pts => pts.map((a, i) => line(a, pts[(i + 1) % pts.length])), cutLoop = loop(rect(2, 2, 4, 4));
  const live = {version: 1, contour: loop(r), cutouts: [cutLoop], cutoutRegions: {0: {version: 1, contour: cutLoop, cutouts: [], sig: S.signature(S.flattenContour(cutLoop))}}, sig: S.signature(r)};
  const mir = A.pcbMirror.shape(poly(null, live)), mv = poly("p1", live); A.moveItem(mv, 5, -2);
  const tr = A.transformItem(poly("p2", live), A.boardTransform([0, 0], [3, 4], 0, false)), prev = A.provideRegionShape(null);
  eq([mir.regionShape.sig, !!mir.regionShape.cutoutRegions?.[0], mv.regionShape.contour[0], mv.regionShape.sig, mv.regionShape.cutoutRegions[0].contour[0],
    tr.regionShape.contour[0], tr.regionShape.cutoutRegions[0].contour[0], typeof prev?.regionOf, A.pcbMirror.shape(poly(null, live)).regionShape.sig, A.provideRegionShape(prev)],
  [S.signature(mir.points), true, line([5, -2], [15, -2]), S.signature(mv.points), line([7, 0], [9, 0]), line([3, 4], [13, 4]), line([5, 6], [7, 6]), "function", undefined, null]);
  load("signals", "rules", "project-rules");
  const badBs = mkProj(), badSig = mkProj(), ok = mkProj(); badBs.documents[1].boardShape = {version: 99, contour: []}; badSig.signals = {version: 1, signals: "not-an-array"}; A.validate(ok);
  throwsAll([[() => A.validate(badBs), /Invalid Waffle editor model/], [() => A.validate(badSig), /Invalid Waffle editor model/],
    [() => A.validate({...ok, rules: {version: 999, list: []}}), /Invalid Waffle editor model/], [() => A.registerValidator("", {}), /non-empty string/]]);
  let calls = 0; const h1 = {project() { calls++; }}, h2 = {project() { calls += 10; }};
  eq([WaffleSignals.projectOf(ok.documents[1]), A.registerValidator("test-custom", h1), A.registerValidator("test-custom", h2)], [ok, null, h1]);
  A.validate(mkProj()); eq([calls, A.registerValidator("test-custom", null)], [10, h2]); A.validate(mkProj()); assert.equal(calls, 10);
}
{ // 3. sheetSubtree, Hierarchy, NoteFields, Journal pours DI & UndoStore.scheduler
  load("sch-objects");
  const [sRoot, sA, sB, sShared, sOther] = ["Root", "Child A", "Child B", "Shared", "Other"].map(n => A.sheet("schematic", n));
  const sym = (id, name, sheet, x = 0) => ({id, kind: "sheetsymbol", name, sheet, x, y: 0, w: 10, h: 10, entries: []});
  sRoot.items.push(sym("sym1", "A", sA.id), sym("sym2", "B", sB.id, 20)); sA.items.push(sym("sym3", "S1", sShared.id)); sB.items.push(sym("sym4", "S2", sShared.id));
  const board = A.sheet("pcb", "Board"), otherBoard = A.sheet("pcb", "Other Board"); board.sync = {scope: [sRoot.id]};
  const proj = {format: "atrium", version: 1, name: "Hier", library: [], documents: [sRoot, sA, sB, sShared, sOther, board, otherBoard]};
  const sub = A.sheetSubtree(proj, [sRoot.id, "missing-id", board.id]), want = [sRoot.id, sA.id, sB.id, sShared.id].sort();
  sShared.items.push(sym("sym-loop", "Back", sA.id));
  eq([[...sub].sort(), [...A.boardSheets(proj, board)].sort(), [...A.scopeSheets(proj, "*", otherBoard)], [...A.sheetSubtree(proj, [sA.id])].sort()],
    [want, want, [sOther.id], [sA.id, sShared.id].sort()]); sShared.items.pop();
  load("hierarchy", "note-fields"); eq([...WaffleHierarchy.subtree(proj, [sRoot.id])].sort(), want); assert.ok(A.sheetInstances());
  const top = A.sheet("schematic", "Top"), child = A.sheet("schematic", "Stage");
  child.items.push({id: "r1", kind: "part", ref: "R1", value: "10k", def: "res", x: 0, y: 0});
  top.items.push(WaffleSchObjects.make("sheetsymbol", [20, 10], {sheet: child.id, name: "Repeat(CH,1,2)"}));
  const noteProj = {format: "atrium", version: 1, name: "NoteHier", library: [], documents: [top, child]};
  const amb = WaffleNoteFields.resolve(noteProj, top, "R1.Value"), picked = amb.candidates[1];
  WaffleHierarchy.publish(noteProj, WaffleHierarchy.compile(noteProj));
  eq([amb.code, amb.candidates.length, WaffleNoteFields.resolve(noteProj, top, "R1.Value", picked.binding).raw], ["ambiguous", 2, "10k"]);
  WaffleHierarchy.invalidatePublished(noteProj); assert.equal(WaffleNoteFields.resolve(noteProj, top, "R1.Value", picked.binding).raw, "10k");
  const prevInst = A.provideSheetInstances(null);
  try { assert.ok(A.sheetInstances() === null && WaffleNoteFields.resolve(noteProj, top, "R1.Value", picked.binding).broken); } finally { A.provideSheetInstances(prevInst); }
  load("fixed-journal", "journal", "undo-store");
  const seen = {held: 0, sizes: 0}, runToken = {__mockRun: true, bytes: 128}, copperToken = {__mockCopper: true, run: runToken}, sizes = [];
  const mockPours = {heldFields: e => e?._copper ? {data: true} : null, copperOf: e => e._copper, isCopper: x => x === copperToken,
    withCopper: (o, x, k) => { o._copper = x; o[k] = "restored"; }, copperRunSizes: (c, v) => { seen.sizes++; if (c === copperToken) v(c.run, c.run.bytes); }};
  const j = WaffleJournal.create({pours: () => (seen.held++, mockPours)});
  j.sync({id: "proj", library: [], documents: [{id: "d1", kind: "pcb", items: [], pcbDrawing: {pours: [{polygon: "p1", layer: "Top", _copper: copperToken, data: "raw"}]}}]});
  j.pourSizes(copperToken, (r, b) => sizes.push([r, b]));
  const plainJ = WaffleJournal.create(); plainJ.sync({id: "proj2", library: [], documents: [{id: "d2", kind: "pcb", items: [], pcbDrawing: {pours: [{polygon: "p1", layer: "Top", data: "abc"}]}}]});
  assert.ok(seen.held > 0 && seen.sizes === 1 && plainJ.node()); eq(sizes, [[runToken, 128]]);
  const U = WaffleUndoStore, J = WaffleJournal, jobsA = new Map(), jobsB = new Map(), cancelledA = []; let seqA = -1, syncC = 0;
  const schedA = {idle: (fn, opts) => { const id = ++seqA; jobsA.set(id, {fn, opts}); return id; }, cancel: id => { cancelledA.push(id); jobsA.delete(id); }};
  const schedB = {idle: (fn, opts) => (jobsB.set(1, {fn, opts}), 1), cancel: id => jobsB.delete(id)}, prev = U.scheduler(schedA);
  try {
    assert.equal(U.scheduler(), schedA); U.reset();
    const doc = {id: "d1", kind: "pcb", items: [track("t1", [[0, 0], [1, 0]])]}, p = {id: "p-sched", library: [], documents: [doc]};
    U.mark(p); assert.ok(jobsA.has(0)); jobsA.get(0).fn({didTimeout: true, timeRemaining: () => 0}); jobsA.delete(0);
    doc.items[0].width = .3; J.touch(p); const [[touchId, touchJob]] = jobsA.entries(); eq([jobsA.size, touchJob.opts?.timeout], [1, 400]);
    U.scheduler(schedB); J.sync(p); assert.ok(jobsA.size === 0 && cancelledA.includes(touchId));
    cancelledA.length = 0; U.scheduler(schedA); doc.items[0].width = .4; J.touch(p);
    const [[fireId, fireJob]] = jobsA.entries(); jobsA.delete(fireId); fireJob.fn(); eq([cancelledA.length, J.unrecorded()], [0, false]);
    U.scheduler({idle(fn) { fn({timeRemaining: () => 50}); return 0; }, cancel() { syncC++; }});
    U.reset(); U.mark(p); doc.items[0].width = .5; J.touch(p); assert.equal(J.unrecorded(), false); U.reset(); U.scheduler({}); eq([syncC, U.scheduler()], [0, null]);
  } finally { U.reset(); U.scheduler(prev); }
}
// 4. WaffleAPICalls Level-7 registry
require("../support/async-suite.cjs")(async () => {
  load("proposal", "api-calls", "atrium-api");
  const C = WaffleAPICalls, API = WaffleAPI, noRead = permHost(mkProj(), {}), withRead = permHost(mkProj(), {"read:project": true});
  const withReg = async (entries, fn) => {
    const prevs = entries.map(([m, ...a]) => [m, a.slice(0, -1), C[m](...a)]);
    try { return await fn(prevs.map(p => p[2])); } finally { for (const [m, k, p] of prevs.reverse()) C[m](...k, p); }
  };
  const withSlides = mkProj(); withSlides.slides = [{id: "s1", name: "Deck", aspect: "16:9", notes: "", source: {kind: "frame", documentId: withSlides.documents[0].id, frameId: "f1"}}];
  const slidesReader = permHost(withSlides, {"read:project": true});
  throwsAll([...["slides.list", "slides.render", "simulation.fieldSolve"].map(m => [() => noRead.call(m, m === "slides.render" ? ["s1"] : [{}]), /read:project/]),
    [() => withRead.call({toString: () => "project.info"}, []), /Unknown API method/], [() => withRead.call("slides.list", ["bad"]), /options object/],
    [() => withRead.call("slides.list", [{ids: 123}]), /ids must be an array/], [() => slidesReader.call("slides.list", [{}]), /unavailable/i],
    [() => withRead.call("slides.render", ["s1"]), /unavailable/i], [() => withRead.call("simulation.fieldSolve", [{}]), /unavailable/i],
    [() => C.registerMethod("bad.method", {run: () => 1}), /explicit permission/], [() => C.registerMethod("bad.method", {permission: "", run: () => 1}), /explicit permission/],
    [() => C.registerMethod("bad.method", {permission: "read:project"}), /run function/]]);
  eq(withRead.call("slides.list", [{}]), {projectId: null, projectName: "Kernel Hooks", slides: []});
  await withReg([["registerMethod", "slides.list", {permission: "read:project", run: (ctx, opts) => ({ok: true, proj: ctx.project().name, opts})}],
    ["registerMethod", "custom.probe", {permission: "edit", run: () => 1}]], ([prevSlides]) => {
    eq([prevSlides, withRead.permissionOf("custom.probe"), API.describe().some(d => d.method === "custom.probe" && d.permission === "edit"),
      withRead.call("slides.list", [{ids: ["a"]}])], [null, "edit", true, {ok: true, proj: "Kernel Hooks", opts: {ids: ["a"]}}]);
    assert.throws(() => noRead.call("slides.list", [{}]), /read:project/);
  });
  assert.throws(() => slidesReader.call("slides.list", [{}]), /unavailable/i);
  await withReg([["registerCommandNamespace", "custom.", {reservedMessage: "Custom namespace is reserved.",
    list: () => [{id: "custom.ping", title: "Ping", owner: "waffle"}], execute: (id, args) => ({id, args})}],
    ["registerCommandNamespace", "custom.sub.", {reservedMessage: "Sub-namespace is reserved."}]], () => {
    const cmdApi = permHost(mkProj(), {"read:project": true, "ui:command": true});
    throwsAll([[() => cmdApi.call("commands.register", ["custom.mine", {}]), /Custom namespace is reserved/],
      [() => cmdApi.call("commands.register", ["custom.sub.mine", {}]), /Sub-namespace is reserved/]]);
    assert.ok(cmdApi.call("commands.list", []).some(c => c.id === "custom.ping")); eq(cmdApi.call("commands.execute", ["custom.ping", [1, 2]]), {id: "custom.ping", args: [1, 2]});
  });
  const pPlace = mkProj(); pPlace.library.push({id: "def-obs", name: "OldPart", prefix: "U", symbol: {pins: [], shapes: []}, obsoleteTest: true},
    {id: "def-state-obs", name: "StateObs", prefix: "U", state: "obsolete", symbol: {pins: [], shapes: []}});
  await withReg([["registerPlaceableCheck", "test-obsolete", def => def?.obsoleteTest ? "OldPart cannot be placed." : null]], () => {
    const editApi = permHost(pPlace, {"read:project": true, "write:edits": true});
    throwsAll([["def-obs", "U1", /OldPart cannot be placed/], ["def-state-obs", "U2", /marked obsolete/]].map(([def, ref, re]) =>
      [() => editApi.api.transaction("Place", tx => { tx.add({kind: "part", def, ref, x: 0, y: 0}, {doc: pPlace.documents[0].id}); }), re]));
  });
  let preparedCount = 0;
  await withReg([["registerDocumentField", "sheet", (doc, v) => { doc.sheet = {size: v.size}; }],
    ["registerPrepare", "transaction", "test-prep", () => async () => { preparedCount++; }]], () =>
    withSlot("routingLayers", () => ["Top", "Inner 1", "Inner 2", "Bottom"], async () => {
      const pEdit = mkProj(), editApi = permHost(pEdit, {"read:project": true, "write:edits": true});
      eq(editApi.api.layers.list().copper, ["Top", "Inner 1", "Inner 2", "Bottom"]);
      const res = await editApi.api.transaction("Set sheet", tx => { tx.setDocument(pEdit.documents[0].id, {sheet: {size: "A4"}}); });
      eq([res.applied, preparedCount, pEdit.documents[0].sheet], [1, 1, {size: "A4"}]);
    }));
  const fakeHost = {ping: () => 1};
  await withReg([["provideTransactionHost", "test-tx", fakeHost]], ([prevTx]) =>
    eq([prevTx, C.transactionHost("test-tx") === fakeHost, C.provideTransactionHost("test-tx", null) === fakeHost, C.transactionHost("test-tx")], [null, true, true, null]));
  console.log("PASS kernel-hooks");
});
