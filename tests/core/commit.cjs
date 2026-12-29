"use strict";
// WaffleCommit (app/kernel/transactions/commit.js) & MCP headless commit semantics.
const {assert, load, suite, clone, withGlobals, flush, docOf, docById} = require("../support/kernel-test.cjs");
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
  finish(3);
});
