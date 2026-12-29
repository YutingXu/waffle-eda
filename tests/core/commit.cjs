"use strict";
// WaffleCommit (app/kernel/transactions/commit.js): the order of a commit, what refuses one, and what a change leaves
// behind when it is refused or throws. The MCP server's operations (mcp/headless.js) commit once each: one that throws
// leaves nothing recorded, settled or counted, and is sent again as if for the first time.
// tests/automation/browser-commit-hosts.cjs compares the editor, scripts, MCP and proposals.
const assert = require("node:assert/strict"), {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "spatial", "pcb-pours", "pcb-appearance", "zip", "fab-outputs", "connectivity", "sch-objects", "hierarchy", "net-intent", "signals", "rules", "router",
  "edit-selection", "pcb-edit", "pcb-draw", "proposal", "commit", "headless-keeper", "board-followers", "sheet-followers", "generic-definitions", "channels", "edit-summary", "sch-author", "teardrops", "command-broker"]) require(appFile(m + ".js"));
require("../../mcp/headless.js");
const A = Waffle, C = WaffleCommit, T = WaffleTeardrops, clone = v => JSON.parse(JSON.stringify(v)), json = JSON.stringify;
let passed = 0;
const test = (name, fn) => { try { fn(); } catch (e) { e.message = name + ": " + e.message; throw e; } passed++; console.log("ok - " + name); };
const keeper = p => WaffleHeadlessKeeper.inPlace(p, WaffleProposal.changedDocuments), run = (p, fn, o) => C.run(keeper(p), fn, o);
// The example board with teardrops, and the id of a track that has some.
function sample() {
  const p = A.validate(WaffleParts.example()), board = p.documents.find(d => d.kind === "pcb");
  T.apply(board, T.plan(board, new Map(p.library.map(d => [d.id, d])), {}));
  return {p, board, track: board.items.find(T.isTeardrop).teardropTrack};
}
const on = (board, track) => board.items.filter(i => i.id === track || i.teardropTrack === track).length;

test("a follower runs in its stage's place, once, with its code; what it says is in the result", () => {
  const {p} = sample(), order = [], made = ["late", "early"].map(id => ({id, title: id, stage: id === "early" ? "value" : "library", needs: ["Waffle"],
    before: (work, W) => order.push("before " + id + " " + (W === A)), settle: (work, W) => { order.push("settle " + id + " " + (W === A)); return {did: id, notes: [id + "."]}; }}));
  made.forEach(C.follower);
  try {
    const r = run(p, () => { order.push("change"); p.name = "Changed"; });
    assert.deepEqual(order, ["before early true", "before late true", "change", "settle early true", "settle late true"]);
    assert.equal(r.followed.get("early"), "early"); assert.deepEqual(r.notes, ["early.", "late."]);
    assert.throws(() => C.follower({id: "x", stage: "sometime"}), /Unknown follower stage/);
  } finally { made.forEach(f => C.follower({id: f.id, title: f.title, stage: f.stage})); }
});

test("a change that is refused or throws gives every object back what it held", () => {
  const {p, board, track} = sample(), before = json(p), item = board.items.find(i => i.id === track), points = item.points, documents = p.documents;
  item.locked = true;
  const locked = json(p), spoil = () => { item.points = [[0, 0], [1, 1]]; board.items = board.items.slice(0, 2); p.library.pop(); board.fresh = 1; };
  assert.equal(run(p, spoil).refused.code, "locked"); assert.equal(json(p), locked);
  delete item.locked;
  assert.throws(() => run(p, () => { spoil(); throw Error("half way"); }), /half way/);
  assert.equal(json(p), before);
  assert.ok(p.documents === documents && p.documents.includes(board) && board.items.includes(item) && item.points === points, "the objects are the same");
});

test("content whose code is not loaded refuses the edit, with the reason and the code to load; content that is not there needs none", () => {
  const {p, board, track} = sample(), before = json(p);
  assert.deepEqual(C.needs(p), [], "all is here");
  delete globalThis.WaffleTeardrops;
  try {
    const drop = board.items.find(T.isTeardrop), {teardropStyle, ...stale} = drop, other = A.project("Other");
    assert.deepEqual(C.needs(p), ["WaffleTeardrops"]);
    assert.deepEqual(C.needs(other, {documents: [{kind: "pcb", items: [drop]}]}), ["WaffleTeardrops"], "what an edit is about to bring");
    assert.deepEqual(C.needs(other, {documents: [{kind: "pcb", items: [stale]}]}), [], "one that is only taken away when it is stale needs no code to make it");
    assert.deepEqual(C.needs(p, {documents: [{kind: "pcb", items: []}]}), [], "the rest of the design is not what the edit brings");
    const {refused} = run(p, () => { throw Error("not made"); });
    assert.equal(refused.code, "code"); assert.match(refused.reason, /^Teardrop shapes cannot follow this edit until their code has loaded\./); assert.deepEqual(refused.needs, ["WaffleTeardrops"]);
    assert.equal(json(p), before);
    const bare = A.project("Bare");
    assert.equal(C.unready(bare), null); assert.ok(!run(bare, () => { bare.name = "Named"; }).refused);
    // An edit that brings such content in cannot leave it unsettled either.
    const drops = board.items.filter(i => i.teardropTrack), empty = bare.documents.find(d => d.kind === "pcb"), was = json(bare);
    assert.equal(run(bare, () => empty.items.push(...clone(drops))).refused.code, "code"); assert.equal(json(bare), was);
  } finally { globalThis.WaffleTeardrops = T; }
  assert.ok(!run(p, () => { board.items.splice(board.items.findIndex(i => i.id === track), 1); }).refused); assert.equal(on(board, track), 0);
});

// ---- MCP
const headless = (op, args = {}, body = "") => { const text = WaffleHeadless(json({op, args}), body), cut = text.indexOf("\n"); return {head: JSON.parse(cut < 0 ? text : text.slice(0, cut)), body: cut < 0 ? "" : text.slice(cut + 1)}; };
const design = () => headless("export").body;
// Counts the settles of a board, and lets the next calls of an authoring function throw once it has made its change.
function watched(fn) {
  const B = WaffleBoardEdit, S = WaffleSchAuthor, count = {settled: 0, made: 0, throws: 0};
  globalThis.WaffleBoardEdit = {...B, settle: (...a) => { count.settled++; return B.settle(...a); }};
  globalThis.WaffleSchAuthor = {...S, deleteItems: (...a) => { const r = S.deleteItems(...a); count.made++; if (count.throws-- > 0) throw Error("stopped half way"); return r; }};
  try { return fn(count); } finally { globalThis.WaffleBoardEdit = B; globalThis.WaffleSchAuthor = S; }
}

test("an MCP operation settles once, and one that throws leaves nothing; sent again it counts once", () => {
  const {p, board, track} = sample(), args = {document_id: board.id, ids: [track]};
  headless("load", {digest: "a"}, json(p));
  const once = watched(count => { const {head} = headless("delete_items", args); assert.equal(count.settled, 1, "settles once"); return {head, design: design()}; });
  assert.equal(on(JSON.parse(once.design).documents.find(d => d.id === board.id), track), 0, "its teardrops went along");
  headless("reset");
  const start = design();
  watched(count => {
    count.throws = 2;
    for (let k = 1; k < 3; k++) {
      assert.throws(() => headless("delete_items", args), /stopped half way/);
      assert.deepEqual([count.made, count.settled], [k, 0]); assert.equal(design(), start); assert.equal(headless("proposal", {tool: "t"}).head.ops, 0, "there is nothing to propose");
    }
    const {head} = headless("delete_items", args);
    assert.deepEqual(head, once.head); assert.equal(design(), once.design); assert.equal(count.settled, 1);
  });
  // After an edit that stands, the next one that throws takes back itself alone.
  const other = JSON.parse(once.design).documents.find(d => d.id === board.id).items.find(i => i.kind === "track").id;
  watched(count => { count.throws = 1; assert.throws(() => headless("delete_items", {...args, ids: [other]}), /stopped half way/); });
  assert.equal(design(), once.design);
});

test("an MCP operation asks for the code that is not loaded before it changes anything, and then goes through", () => {
  const {p, board, track} = sample(), args = {document_id: board.id, ids: [track]};
  headless("load", {digest: "b"}, json(p));
  const start = design();
  delete globalThis.WaffleTeardrops;
  try { watched(count => { assert.deepEqual(headless("delete_items", args).head, {followModules: ["teardrops"]}); assert.equal(count.made, 0); }); }
  finally { globalThis.WaffleTeardrops = T; }
  assert.equal(design(), start);
  headless("delete_items", args); assert.equal(on(JSON.parse(design()).documents.find(d => d.id === board.id), track), 0);
});

test("a locked object refuses an MCP operation whole", () => {
  const {p, board, track} = sample();
  board.items.find(i => i.id === track).locked = true;
  headless("load", {digest: "c"}, json(p));
  const start = design();
  assert.throws(() => headless("delete_items", {document_id: board.id, ids: [track]}), /locked/); assert.equal(design(), start);
});

// An operation whose number fields cannot be worked out did not succeed either: the settlement that fails takes it back.
require("../support/async-suite.cjs")(async () => {
  const {p, board, track} = sample(), N = globalThis.WaffleNumericFields;
  globalThis.WaffleNumericFields = {settle: async () => { throw Error("formula failed"); }, stored: () => null};
  try {
    headless("load", {digest: "d"}, json(p));
    const entry = {target: {documentId: board.id, itemId: track, path: ["width"]}, source: "= 1"}, S = WaffleSchAuthor;
    globalThis.WaffleSchAuthor = {...S, deleteItems: (q, a) => { q.numericExpressions = [entry]; return S.deleteItems(q, a); }};
    const start = design();
    try { assert.deepEqual(headless("delete_items", {document_id: board.id, ids: [track]}).head.settlementModules, ["numeric-fields"]); } finally { globalThis.WaffleSchAuthor = S; }
    let r = headless("settlement").head;
    for (let k = 0; r.pendingNumeric && k < 20; k++) { await null; await null; r = headless("settlement").head; }
    assert.equal(r.error, "formula failed"); assert.equal(design(), start, "the edit is taken back");
  } finally { globalThis.WaffleNumericFields = N; }
  console.log("ok - an MCP operation whose number fields fail leaves nothing");

  // Async Butter command: job deleted before a locked refusal (no leak across >16 refusals, no commit during cancel
  // or microtask window), and job kept across followModules until retry.
  const SPEC = {id: "removeTrack", kind: "edit", replayable: false,
    contract: {modes: ["plan", "write"], defaultMode: "write", surfaces: ["mcp"],
      schema: {type: "object", properties: {doc: {type: "string"}, id: {type: "string"}}, required: ["doc", "id"], additionalProperties: false}}};
  let releaseTrack = null;
  WaffleButter.register("commitTest", {
    async removeTrack({doc, id}, {project}) {
      await new Promise(r => { releaseTrack = r; });
      const d = project.documents.find(x => x.id === doc), item = d.items.find(i => i.id === id);
      return {result: {id}, ops: [{op: "remove", target: "item", document: doc, id, before: item}]};
    }
  });
  const b = sample(), tr = b.board.items.find(i => i.id === b.track);
  const call = digest => headless("butter_command", {feature: "commitTest", spec: SPEC, args: {doc: b.board.id, id: b.track},
    mode: "write", allowWrite: true, sourceRevision: digest, enabled: ["commitTest"], nested: {}, pipeline: false});
  const finishTrack = async () => { const r = releaseTrack; releaseTrack = null; r?.(); for (let n = 0; n < 5; n++) await null; };
  tr.locked = true;
  headless("load", {digest: "e"}, json(b.p));
  const held = design();
  for (let k = 0; k < 18; k++) {
    const id = call("e").head.pendingButter;
    assert.ok(id, "pending butter job on attempt " + k);
    await null;
    assert.equal(headless("butter_result", {id}).head.pendingButter, id, "stays pending until job.result is ready");
    await finishTrack();
    assert.throws(() => headless("butter_result", {id}), /locked/);
    assert.equal(design(), held); assert.equal(headless("proposal", {tool: "t"}).head.ops, 0);
    assert.equal(headless("butter_result", {id}).head.code, "unsupported_command", "job deleted before refusal");
  }
  delete tr.locked;
  headless("load", {digest: "f"}, json(b.p));
  const clean = design(), cid = call("f").head.pendingButter;
  await null;
  headless("butter_result", {id: cid, cancel: true});
  await finishTrack();
  assert.equal(design(), clean, "cancelled butter job does not commit");
  delete globalThis.WaffleTeardrops;
  let fid;
  try {
    fid = call("f").head.pendingButter;
    await finishTrack();
    assert.deepEqual(headless("butter_result", {id: fid}).head, {followModules: ["teardrops"]});
  } finally { globalThis.WaffleTeardrops = T; }
  let res = headless("butter_result", {id: fid}).head;
  for (let k = 0; res.pendingButter && k < 10; k++) { await null; res = headless("butter_result", {id: fid}).head; }
  assert.equal(res.changes, 1); assert.equal(on(JSON.parse(design()).documents.find(d => d.id === b.board.id), b.track), 0);
  assert.equal(headless("butter_result", {id: fid}).head.code, "unsupported_command");
  console.log("ok - an async Butter command deletes its job before refusal and keeps it across followModules");
  // finish() restores state via host.putBack when record() returns false or throws.
  {
    const putBacks = [];
    const proj = {id: "p-rb", library: [], documents: [{id: "d1", kind: "pcb", items: [{id: "t1", kind: "track", x: 1}]}]};
    const mkHost = () => ({
      project: () => proj, doc: () => proj.documents[0],
      mark: () => ({saved: 1}),
      lockedChanges: () => [],
      putBack: (st, reason, err) => putBacks.push({st, reason, msg: err?.message}),
    });
    const rFalse = C.run(mkHost(), () => { proj.documents[0].items[0].x = 2; }, {label: "false-rec", record: () => false});
    assert.deepEqual(rFalse.refused, {code: "host", reason: ""});
    assert.deepEqual(putBacks.at(-1), {st: {saved: 1}, reason: "rollback", msg: undefined});
    assert.throws(() => C.run(mkHost(), () => { proj.documents[0].items[0].x = 3; }, {label: "throw-rec", record: () => { throw Error("boom-rec"); }}), /boom-rec/);
    assert.deepEqual(putBacks.at(-1), {st: {saved: 1}, reason: "rollback", msg: "boom-rec"});
    console.log("ok - finish() rolls back via putBack when record() returns false or throws");
  }
  console.log("PASS commit: " + (passed + 3) + " tests");
});
