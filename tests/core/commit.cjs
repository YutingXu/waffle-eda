"use strict";
// WaffleCommit (app/kernel/transactions/commit.js) & MCP headless commit semantics.
const {assert, load, suite, clone, withGlobals, withSlot, flush, docOf, docById} = require("../support/kernel-test.cjs");
load("model", "parts", "spatial", "pcb-pours", "pcb-appearance", "zip", "fab-outputs", "connectivity", "sch-objects", "hierarchy", "net-intent",
  "signals", "rules", "router", "edit-selection", "pcb-edit", "pcb-draw", "proposal", "commit", "headless-keeper", "board-followers",
  "sheet-followers", "generic-definitions", "channels", "edit-summary", "sch-author", "teardrops", "command-broker");
require("../../mcp/headless.js");
const A = Waffle, C = WaffleCommit, T = WaffleTeardrops, json = JSON.stringify, eq = assert.deepEqual, {test, finish} = suite("commit");
const run = (p, fn, o) => C.run(WaffleHeadlessKeeper.inPlace(p, WaffleProposal.changedDocuments), fn, o);
function sample() {
  const p = A.validate(WaffleParts.example()), board = docOf(p, "pcb");
  T.apply(board, T.plan(board, new Map(p.library.map(d => [d.id, d])), {}));
  return {p, board, track: board.items.find(T.isTeardrop).teardropTrack};
}
const on = (board, trk) => board.items.filter(i => i.id === trk || i.teardropTrack === trk).length;
const headless = (op, args = {}, body = "") => {
  const t = WaffleHeadless(json({op, args}), body), i = t.indexOf("\n");
  return {head: JSON.parse(i < 0 ? t : t.slice(0, i)), body: i < 0 ? "" : t.slice(i + 1)};
};
const design = () => headless("export").body, br = (id, ex) => headless("butter_result", {id, ...ex}).head;
const watched = fn => {
  const B = WaffleBoardEdit, S = WaffleSchAuthor, count = {settled: 0, made: 0, throws: 0};
  return withGlobals({WaffleBoardEdit: {...B, settle: (...a) => (count.settled++, B.settle(...a))},
    WaffleSchAuthor: {...S, deleteItems: (...a) => { const r = S.deleteItems(...a); count.made++; if (count.throws-- > 0) throw Error("stopped half way"); return r; }}}, () => fn(count));
};

test("followers, rollback on throw/lock, missing-code refusal & MCP headless commits", () => {
  const {p, board, track} = sample(), order = [];
  const made = ["late", "early"].map(id => ({id, title: id, stage: id === "early" ? "value" : "library", needs: ["Waffle"],
    before: (_w, W) => order.push("before " + id + " " + (W === A)), settle: (_w, W) => (order.push("settle " + id + " " + (W === A)), {did: id, notes: [id + "."]})}));
  made.forEach(C.follower);
  try {
    const r = run(p, () => { order.push("change"); p.name = "Changed"; });
    eq([order, r.followed.get("early"), r.notes], [["before early true", "before late true", "change", "settle early true", "settle late true"], "early", ["early.", "late."]]);
    assert.throws(() => C.follower({id: "x", stage: "sometime"}), /Unknown follower stage/);
  } finally { made.forEach(f => C.follower({id: f.id, title: f.title, stage: f.stage})); }
  const before = json(p), item = board.items.find(i => i.id === track), pts = item.points, docs = p.documents; item.locked = true;
  const locked = json(p), spoil = () => { item.points = [[0, 0], [1, 1]]; board.items = board.items.slice(0, 2); p.library.pop(); board.fresh = 1; };
  eq([run(p, spoil).refused.code, json(p)], ["locked", locked]); delete item.locked;
  assert.throws(() => run(p, () => { spoil(); throw Error("half way"); }), /half way/);
  assert.ok(json(p) === before && p.documents === docs && p.documents.includes(board) && board.items.includes(item) && item.points === pts); eq(C.needs(p), []);
  withGlobals({WaffleTeardrops: undefined}, () => {
    const drop = board.items.find(T.isTeardrop), {teardropStyle, ...stale} = drop, other = A.project("Other"), bare = A.project("Bare");
    eq([C.needs(p), C.needs(other, {documents: [{kind: "pcb", items: [drop]}]}), C.needs(other, {documents: [{kind: "pcb", items: [stale]}]}),
      C.needs(p, {documents: [{kind: "pcb", items: []}]})], [["WaffleTeardrops"], ["WaffleTeardrops"], [], []]);
    const {refused} = run(p, () => { throw Error("not made"); }), drops = board.items.filter(i => i.teardropTrack), empty = docOf(bare, "pcb");
    assert.ok(refused.code === "code" && /^Teardrop shapes cannot follow this edit until their code has loaded\./.test(refused.reason) && json(p) === before);
    eq([refused.needs, C.unready(bare), !run(bare, () => { bare.name = "Named"; }).refused], [["WaffleTeardrops"], null, true]);
    const was = json(bare); eq([run(bare, () => empty.items.push(...clone(drops))).refused.code, json(bare)], ["code", was]);
  });
  assert.ok(!run(p, () => { board.items.splice(board.items.findIndex(i => i.id === track), 1); }).refused && on(board, track) === 0);
  const s = sample(), args = {document_id: s.board.id, ids: [s.track]}; headless("load", {digest: "a"}, json(s.p));
  const once = watched(c => { const {head} = headless("delete_items", args); assert.equal(c.settled, 1); return {head, design: design()}; });
  assert.equal(on(docById(JSON.parse(once.design), s.board.id), s.track), 0); headless("reset"); const start = design();
  watched(c => {
    c.throws = 2;
    for (let k = 1; k < 3; k++) {
      assert.throws(() => headless("delete_items", args), /stopped half way/);
      eq([c.made, c.settled, design(), headless("proposal", {tool: "t"}).head.ops], [k, 0, start, 0]);
    }
    eq([headless("delete_items", args).head, design(), c.settled], [once.head, once.design, 1]);
  });
  const other = docById(JSON.parse(once.design), s.board.id).items.find(i => i.kind === "track").id;
  watched(c => { c.throws = 1; assert.throws(() => headless("delete_items", {...args, ids: [other]}), /stopped half way/); }); assert.equal(design(), once.design);
  headless("load", {digest: "b"}, json(s.p)); const s2 = design();
  withGlobals({WaffleTeardrops: undefined}, () => watched(c => eq([headless("delete_items", args).head, c.made], [{followModules: ["teardrops"]}, 0])));
  assert.equal(design(), s2); headless("delete_items", args); assert.equal(on(docById(JSON.parse(design()), s.board.id), s.track), 0);
  const l = sample(); l.board.items.find(i => i.id === l.track).locked = true; headless("load", {digest: "c"}, json(l.p)); const s3 = design();
  assert.throws(() => headless("delete_items", {document_id: l.board.id, ids: [l.track]}), /locked/); assert.equal(design(), s3);
});

function withCollabKeeper(fn) {
  const proj = A.validate({
    format: "atrium", version: 1, name: "CollabCommit", library: [],
    documents: [
      {id: "doc-sch", kind: "schematic", name: "Sheet", grid: 1.27, items: [{id: "w0", kind: "wire", points: [[0, 0], [10, 0]]}], outline: [], notes: []},
      {id: "doc-pcb", kind: "pcb", name: "Board", grid: .5, outline: [[0, 0], [50, 0], [50, 40], [0, 40]], notes: [],
        items: [{id: "t0", kind: "track", layer: "Top", width: .25, net: "N1", points: [[2, 2], [12, 2]]}, {id: "v1", kind: "via", x: 12, y: 2, diameter: .6, drill: .3, net: "N1", layer: "Multi"}]}
    ]
  });
  const [sch, pcb] = proj.documents, item = id => proj.documents.flatMap(d => d.items).find(i => i.id === id);
  const heldIds = new Set(), lockedDocs = new Set(), opts = {doc: null, obj: null};
  let followerHook = null;
  C.follower({id: "test-collab-keeper-follower", title: "Test collab follower", stage: "copy",
    reads: () => !!followerHook, settle: work => followerHook ? followerHook(work) : null});
  const differ = (was, now) => {
    const oldById = new Map((was?.documents || []).map(d => [d.id, d]));
    return (now?.documents || []).filter(d => !oldById.has(d.id) || json(oldById.get(d.id)) !== json(d)).map(d => d.id);
  };
  const keeper = WaffleHeadlessKeeper.inPlace(proj, differ);
  try {
    return withSlot("collab", {
      guardDocument(id, o) { opts.doc = o; return lockedDocs.has(id) ? "Bob is editing " + id : ""; },
      guardObjects(ids, o) {
        opts.obj = o;
        if (ids == null) return heldIds.size ? "Alice is editing" : "";
        for (const id of ids) if (heldIds.has(id)) return "Alice is editing " + id;
        return "";
      },
      lockedIds: () => [...heldIds]
    }, () => fn({proj, sch, pcb, item, heldIds, lockedDocs, opts, keeper, setFollower: h => { followerHook = h; }}));
  } finally {
    followerHook = null;
    C.follower({id: "test-collab-keeper-follower", title: "Test collab follower", stage: "copy"});
  }
}

test("WaffleHeadlessKeeper held rollback, judge(), cross-doc locks & diffProjectIds()", () => {
  withCollabKeeper(({proj, sch, pcb, item, heldIds, lockedDocs, opts, keeper, setFollower}) => {
    // 1. Upfront refusal in begin() even when scoped is false; silent opts passed to collab guards.
    heldIds.add("v1");
    let ran = false;
    const r1 = C.run(keeper, () => { ran = true; }, {doc: pcb, items: ["v1"], scoped: false});
    assert.equal(r1.refused?.code, "held", "non-scoped commit with held items refuses upfront");
    eq([opts.obj?.silent, opts.doc?.silent, ran], [true, true, false]);

    // 2. Gesture/non-scoped edit mutating unlocked t0 + held v1 (only t0 in touched): changedIds catches v1 and rolls back BOTH.
    const t0Before = clone(item("t0")), v1Before = clone(item("v1"));
    const work = C.begin(keeper, {doc: pcb, gesture: true});
    assert.ok(!work.refused);
    item("t0").width = .99; item("v1").x = 88;
    const r2 = C.finish(work, {touched: [item("t0")]});
    assert.equal(r2.refused?.code, "held", "gesture mutating a held object is refused via changedIds");
    eq([item("t0"), item("v1")], [t0Before, v1Before]);

    // 3. Follower touching a held object rolls back both primary edit and follower mutation.
    setFollower(w => { const v = w.project.documents[1].items.find(i => i.id === "v1"); if (v) v.x = 999; return {did: 1, held: ["v1"]}; });
    const r3 = C.run(keeper, () => { item("t0").width = .77; }, {doc: pcb, documents: [pcb.id], touched: [item("t0")]});
    assert.equal(r3.refused?.code, "held", "follower touching a held item refuses the commit");
    eq([item("t0"), item("v1")], [t0Before, v1Before]);

    // 4. Once released, the same edit commits cleanly.
    setFollower(null); heldIds.clear();
    const r4 = C.run(keeper, () => { item("t0").width = .77; }, {doc: pcb, documents: [pcb.id], touched: [item("t0")]});
    assert.equal(r4.refused, undefined); assert.equal(item("t0").width, .77);

    // 5. Document-level metadata mutation on a soft-locked doc caught by diffProjectIds + WaffleHeadlessKeeper.
    heldIds.add(pcb.id);
    const pcbNameBefore = pcb.name;
    const metaRes = C.run(keeper, () => { pcb.name = "Renamed Locked Board"; }, {doc: pcb});
    assert.equal(metaRes.refused?.code, "held", "document metadata edit on soft-locked doc refuses via diffProjectIds");
    assert.equal(pcb.name, pcbNameBefore);
    heldIds.clear();

    // 6. Undeclared cross-doc edit: declared on unlocked sch, mutates locked pcb -> refused & rolled back atomically.
    lockedDocs.add(pcb.id);
    const schNameBefore = sch.name, v1X = item("v1").x;
    const crossRes = C.run(keeper, () => { sch.name = "Unlocked Sheet Change"; item("v1").x = 444; },
      {doc: sch, documents: [sch.id], touched: [{doc: sch, fields: ["name"]}]});
    assert.equal(crossRes.refused?.code, "closed", "undeclared cross-doc edit touching locked pcb is refused");
    eq([sch.name, item("v1").x], [schNameBefore, v1X]);

    // 7. Follower mutating locked pcb during edit declared on unlocked sch -> refused & rolled back atomically.
    setFollower(w => { const b = w.project.documents.find(d => d.id === "doc-pcb"); if (b) b.name = "Follower Touched PCB"; return {did: [{doc: b, changed: true}], touched: [{doc: b, fields: ["name"]}]}; });
    const folRes = C.run(keeper, () => { sch.name = "Triggers Follower"; }, {doc: sch, documents: [sch.id], touched: [{doc: sch, fields: ["name"]}]});
    assert.equal(folRes.refused?.code, "closed", "follower touching locked doc refuses the commit");
    eq([sch.name, pcb.name], [schNameBefore, pcbNameBefore]);
    setFollower(null);

    // 8. Explicit documents: [] allows project/library-only edits while viewing a locked doc; omitted documents checks [doc.id].
    const projNameBefore = proj.name;
    const projOnlyRes = C.run(keeper, () => { proj.name = "Renamed Project"; }, {doc: pcb, documents: [], touched: [{fields: ["name"]}]});
    assert.ok(!projOnlyRes.refused && proj.name === "Renamed Project");
    proj.name = projNameBefore;
    assert.equal(C.run(keeper, () => { proj.name = "Should Refuse"; }, {doc: pcb}).refused?.code, "closed");
    assert.equal(proj.name, projNameBefore);

    // 9. Deleting a locked document without declaring it in documents is caught in finish() and judge().
    const delRes = C.run(keeper, () => { proj.documents = proj.documents.filter(d => d.id !== pcb.id); }, {doc: sch, documents: [sch.id]});
    assert.equal(delRes.refused?.code, "closed"); assert.ok(proj.documents.some(d => d.id === pcb.id));
    const delMark = keeper.mark();
    proj.documents = proj.documents.filter(d => d.id !== pcb.id);
    assert.equal(C.judge(keeper, delMark)?.code, "closed", "judge() detects deletion of a locked document");
    keeper.putBack(delMark, "reject"); assert.ok(proj.documents.some(d => d.id === pcb.id));

    // 10. WaffleCommit.judge() enforces closed docs, held objects, and accepts unlocked mutations.
    const mark1 = keeper.mark(); item("v1").x = 555;
    assert.equal(C.judge(keeper, mark1)?.code, "closed", "judge() refuses mutation on locked document");
    keeper.putBack(mark1, "reject"); lockedDocs.clear();

    heldIds.add("v1");
    const mark2 = keeper.mark(); item("v1").x = 666;
    assert.equal(C.judge(keeper, mark2)?.code, "held", "judge() refuses mutation on soft-locked object");
    keeper.putBack(mark2, "reject"); heldIds.clear();

    const mark3 = keeper.mark(); item("v1").x = 777;
    assert.equal(C.judge(keeper, mark3), null, "judge() accepts unlocked mutation");
    keeper.putBack(mark3, "reject");

    // 11. WaffleCommit.diffProjectIds() skips derived PCB pour keys via WaffleCopper.
    const dWas = clone(proj), dNow = clone(proj);
    dNow.documents[1].pcbDrawing = {
      pourUnverified: ["poly"],
      wafflePourUnverified1: {format: "waffle.pour-unverified/1", owners: ["poly"]},
      importedPourSignature: "0123456789abcdef"
    };
    eq(C.diffProjectIds(dWas, dNow), [], "derived pour keys do not report PCB in diffProjectIds()");
    dNow.documents[1].pcbDrawing.annotations = {note: "authored"};
    eq(C.diffProjectIds(dWas, dNow), ["doc-pcb"], "authored pcbDrawing annotations still report PCB in diffProjectIds()");
  });
});

require("../support/async-suite.cjs")(async () => {
  const {p, board, track} = sample(), S = WaffleSchAuthor;
  await withGlobals({WaffleNumericFields: {settle: async () => { throw Error("formula failed"); }, stored: () => null}}, async () => {
    headless("load", {digest: "d"}, json(p));
    const entry = {target: {documentId: board.id, itemId: track, path: ["width"]}, source: "= 1"}, start = design();
    withGlobals({WaffleSchAuthor: {...S, deleteItems: (q, a) => (q.numericExpressions = [entry], S.deleteItems(q, a))}}, () =>
      eq(headless("delete_items", {document_id: board.id, ids: [track]}).head.settlementModules, ["numeric-fields"]));
    let r = headless("settlement").head; for (let k = 0; r.pendingNumeric && k < 20; k++) { await flush(2); r = headless("settlement").head; }
    eq([r.error, design()], ["formula failed", start]);
  });
  const SPEC = {id: "removeTrack", kind: "edit", replayable: false, contract: {modes: ["plan", "write"], defaultMode: "write", surfaces: ["mcp"],
    schema: {type: "object", properties: {doc: {type: "string"}, id: {type: "string"}}, required: ["doc", "id"], additionalProperties: false}}};
  let releaseTrack = null;
  WaffleButter.register("commitTest", {async removeTrack({doc, id}, {project}) {
    await new Promise(r => { releaseTrack = r; });
    return {result: {id}, ops: [{op: "remove", target: "item", document: doc, id, before: docById(project, doc).items.find(i => i.id === id)}]};
  }});
  const b = sample(), tr = b.board.items.find(i => i.id === b.track), finishTrack = async () => { const r = releaseTrack; releaseTrack = null; r?.(); await flush(5); };
  const call = digest => headless("butter_command", {feature: "commitTest", spec: SPEC, args: {doc: b.board.id, id: b.track},
    mode: "write", allowWrite: true, sourceRevision: digest, enabled: ["commitTest"], nested: {}, pipeline: false});
  tr.locked = true; headless("load", {digest: "e"}, json(b.p)); const held = design();
  for (let k = 0; k < 18; k++) {
    const id = call("e").head.pendingButter; assert.ok(id); await null; assert.equal(br(id).pendingButter, id);
    await finishTrack(); assert.throws(() => br(id), /locked/); eq([design(), headless("proposal", {tool: "t"}).head.ops, br(id).code], [held, 0, "unsupported_command"]);
  }
  delete tr.locked; headless("load", {digest: "f"}, json(b.p)); const clean = design(), cid = call("f").head.pendingButter;
  await null; br(cid, {cancel: true}); await finishTrack(); assert.equal(design(), clean);
  let fid; await withGlobals({WaffleTeardrops: undefined}, async () => { fid = call("f").head.pendingButter; await finishTrack(); eq(br(fid), {followModules: ["teardrops"]}); });
  let res = br(fid); for (let k = 0; res.pendingButter && k < 10; k++) { await null; res = br(fid); }
  eq([res.changes, on(docById(JSON.parse(design()), b.board.id), b.track), br(fid).code], [1, 0, "unsupported_command"]);
  const putBacks = [], proj = {id: "p-rb", library: [], documents: [{id: "d1", kind: "pcb", items: [{id: "t1", kind: "track", x: 1}]}]};
  const mkHost = () => ({project: () => proj, doc: () => proj.documents[0], mark: () => ({saved: 1}), lockedChanges: () => [],
    putBack: (st, reason, err) => putBacks.push({st, reason, msg: err?.message})});
  eq(C.run(mkHost(), () => { proj.documents[0].items[0].x = 2; }, {label: "f", record: () => false}).refused, {code: "host", reason: ""});
  eq(putBacks.at(-1), {st: {saved: 1}, reason: "rollback", msg: undefined});
  assert.throws(() => C.run(mkHost(), () => { proj.documents[0].items[0].x = 3; }, {label: "t", record: () => { throw Error("boom-rec"); }}), /boom-rec/);
  eq(putBacks.at(-1), {st: {saved: 1}, reason: "rollback", msg: "boom-rec"});

  // S1 / M5 / M6: WaffleCommit.collab surface, scoped begin() with changedIds, skipCollab, bare {doc} hints, and no-op board follower perf.
  assert.equal(WaffleKernelHost.collab, undefined, "WaffleKernelHost no longer exposes a collab() backdoor");
  const prevCollab = WaffleKernelHost.get("collab");
  try {
    const held = new Set(["other-item"]), lockedDocs = new Set(["locked-doc"]);
    let flushed = 0, left = null, saveArgs = null, undoArgs = null;
    WaffleKernelHost.provide("collab", Object.freeze({
      guardDocument: (id, opts) => lockedDocs.has(id) ? "Peer holds " + id + (opts?.silent ? "" : "!") : "",
      guardObjects: ids => {
        if (ids == null) return held.size ? "Peer holds an object" : "";
        for (const id of ids) if (held.has(id)) return "Peer holds " + id;
        return "";
      },
      objectsBlocked: ids => ids == null ? held.size > 0 : [...ids].some(id => held.has(id)),
      lockedIds: () => [...held],
      lockingActive: () => true,
      beforeSave: (api, ids) => { saveArgs = [api, ids]; return "ok-save"; },
      liveActive: () => true,
      historyAvailability: () => ({undo: true, redo: false}),
      undo: (redo, opts) => { undoArgs = [redo, opts]; return {handled: true}; },
      flush: () => { flushed++; },
      leave: imm => { left = imm; }
    }));
    eq(C.collab.isDocumentBlocked("locked-doc"), true);
    eq(C.collab.isDocumentBlocked("d1"), false);
    eq(C.collab.objectsBlocked(["other-item"]), true);
    eq(C.collab.objectsBlocked(["t1"]), false);
    eq(C.collab.lockedIds(), ["other-item"]);
    eq(C.collab.lockingActive(), true);
    eq(C.collab.beforeSave("api", new Set(["d1"])), "ok-save");
    eq(saveArgs, ["api", new Set(["d1"])]);
    eq(C.collab.liveActive(), true);
    eq(C.collab.historyAvailability(), {undo: true, redo: false});
    eq(C.collab.undo(false, {silent: true}), {handled: true});
    eq(undoArgs, [false, {silent: true}]);
    C.collab.flush(); C.collab.leave(true);
    eq([flushed, left], [1, true]);

    // M6: scoped edit without items succeeds when host provides changedIds and peer holds an unrelated item.
    let changedIdsCalls = 0, docsCalls = 0;
    const mkScopedHost = (changedFn, extra = {}) => ({
      project: () => proj, doc: () => proj.documents[0], mark: () => ({saved: 1}),
      lockedChanges: () => [], putBack: () => {},
      documents: () => { docsCalls++; return []; },
      ...(changedFn ? {changedIds: (...a) => { changedIdsCalls++; return changedFn(...a); }} : {}),
      ...extra
    });
    const okScoped = C.run(mkScopedHost(() => ["t1"]), () => { proj.documents[0].items[0].x = 4; }, {documents: ["d1"], scoped: true});
    assert.ok(!okScoped.refused, "scoped edit without items succeeds when unrelated item is held");
    eq(okScoped.followed.get("board"), undefined, "M5: no-op board follower returns null");
    eq([changedIdsCalls, docsCalls], [1, 1], "M5: no-op board follower skips second changedIds/documents pass");
    const hitHeld = C.run(mkScopedHost(() => ["other-item"]), () => {}, {documents: ["d1"], scoped: true});
    eq(hitHeld.refused?.code, "held", "post-edit changedIds catches held item");
    const nullDiff = C.run(mkScopedHost(() => null), () => {}, {documents: ["d1"], scoped: true});
    eq(nullDiff.refused?.code, "held", "null changedIds fails closed post-edit");
    const noDiffHost = C.begin(mkScopedHost(null), {documents: ["d1"], scoped: true});
    eq(noDiffHost.refused?.code, "held", "host without changedIds still fails closed upfront");
    // Bare {doc} hint checks doc.id against guardObjects
    held.add("d1");
    const bareDocHint = C.run(mkScopedHost(() => []), () => {}, {touched: {doc: proj.documents[0]}});
    eq(bareDocHint.refused?.code, "held", "bare {doc} hint checks doc.id against guardObjects");
    held.delete("d1");
    // Numeric follower `did` counts (e.g. dynamic-symbols returning [1]) trigger post-follower lock checks.
    let dynRuns = 0;
    C.follower({id: "test-numeric-did", stage: "library", title: "Numeric did", reads: () => true,
      settle: () => ({did: [++dynRuns === 1 ? 1 : 0]})});
    try {
      let calls = 0;
      const dynHit = C.run(mkScopedHost(() => (++calls === 1 ? ["t1"] : ["other-item"])), () => {}, {documents: ["d1"], scoped: true});
      eq(dynHit.refused?.code, "held", "numeric did > 0 triggers post-follower changedIds lock check");
      eq(calls, 2, "post-follower changedIds ran after numeric did > 0");
      calls = 0;
      const dynNoop = C.run(mkScopedHost(() => { calls++; return ["t1"]; }), () => {}, {documents: ["d1"], scoped: true});
      assert.ok(!dynNoop.refused, "numeric did === 0 does not run spurious post-follower pass");
      eq(calls, 1, "numeric did === 0 skips second changedIds pass");
    } finally {
      C.follower({id: "test-numeric-did", stage: "library", title: "Numeric did", reads: () => false, settle: () => null});
    }
    // skipCollab suppresses collab gates while preserving host.closed
    const skipped = C.run(mkScopedHost(() => ["other-item"], {skipCollab: true}), () => {}, {documents: ["locked-doc"], scoped: true});
    assert.ok(!skipped.refused, "skipCollab suppresses collab document and object gates");
    const hostClosedStillRuns = C.run(mkScopedHost(() => [], {skipCollab: true, closed: () => "Read-only"}), () => {}, {documents: ["d1"]});
    eq(hostClosedStillRuns.refused, {code: "closed", reason: "Read-only"});
  } finally {
    WaffleKernelHost.provide("collab", prevCollab);
  }
  finish(3);
});
