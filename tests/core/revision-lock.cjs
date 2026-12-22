"use strict";
// The edit lock on a released revision (WaffleRevisionRecord: locked, blocked, allow, commit, refused) and the proposal commit
// that answers to it whichever host applies the edit (WaffleProposal.applyChecked, prepare). The headless API, MCP and
// command hosts are held to it in tests/project/variants-revisions.cjs, the editor in tests/project/browser-drafts-switch.cjs.
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of ["model", "parts", "source-file", "format-2-codec", "format-2-upgrades", "format-2-units", "format-2-values", "format-2-model", "revision-store", "proposal", "atrium-api"]) require(appFile(name + ".js"));
const A = Waffle, R = WaffleRevisionRecord, S = WaffleRevisionStore, P = WaffleProposal, {WaffleAPI} = globalThis;
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
const date = new Date(Date.UTC(2026, 10, 19, 12, 0, 0));
const READ_ONLY = {message: "Rev A is released and read-only. Start a new revision to edit it.", quiet: true};
const draft = () => { const p = WaffleParts.example(); S.start(p, {date}); return p; };
const released = () => { const p = draft(); S.freeze(p, {date}); return p; };
const track = p => p.documents.find(d => d.kind === "pcb").items.find(i => i.kind === "track");
const build = (p, change) => { const after = A.clone(p); change(after); return P.build(p, after, {allowV1: false, tool: "test", summary: "Test"}).proposal; };
const widen = p => build(p, q => { track(q).width += 0.1; });
const release = p => build(p, q => S.freeze(q, {date}));

test("a released or obsolete working revision is locked; a draft or an untracked design is not", () => {
  const p = WaffleParts.example();
  assert.equal(R.locked(p), false);
  S.start(p, {date});
  assert.equal(R.locked(p), false);
  S.freeze(p, {date});
  assert.equal(R.locked(p), true);
  S.setStatus(p, "A", "obsolete");
  assert.equal(R.locked(p), true);
  assert.equal(R.locked({revision: " A "}), false, "a label from before revision records is a draft");
  assert.equal(R.locked({revision: {letter: "A", status: "approved"}}), true, "a status from a newer Waffle is frozen");
});

test("allow lifts the lock for one project object on one synchronous call", () => {
  const p = released(), other = released(), copy = A.clone(p);
  assert.equal(R.blocked(p), true);
  const seen = R.allow(() => {
    assert.equal(R.blocked(p), false);
    assert.equal(R.blocked(copy), true, "a copy with the same project ID stays read-only");
    assert.equal(R.blocked(other), true, "another released project stays read-only");
    R.allow(() => assert.equal(R.blocked(p), true), other);
    assert.equal(R.blocked(p), false, "a nested allow gives the permission back");
    return "value";
  }, p);
  assert.equal(seen, "value");
  assert.equal(R.blocked(p), true, "the permission ends with the call");
  assert.throws(() => R.allow(() => { throw Error("failed"); }, p), /failed/);
  assert.equal(R.blocked(p), true, "and when the call throws");
  assert.equal(R.blocked(draft()), false);
});

test("commit refuses an edit to a read-only revision before it runs", () => {
  const p = released();
  let ran = false;
  assert.throws(() => R.commit(p, () => { ran = true; }), READ_ONLY);
  assert.equal(ran, false);
  assert.equal(R.allow(() => R.commit(p, () => "kept"), p), "kept");
  assert.equal(R.commit(draft(), () => "kept"), "kept");
});

test("commit refuses an edit that releases the revision outside allow and keeps one inside it", () => {
  const q = draft();
  assert.throws(() => R.commit(q, () => S.freeze(q, {date})), READ_ONLY);
  const r = draft();
  R.allow(() => R.commit(r, () => S.freeze(r, {date})), r);
  assert.equal(R.locked(r), true);
  // Released and the next draft opened: it ends on a draft, but the history seals at the release all the same.
  const n = draft();
  assert.throws(() => R.commit(n, () => { S.freeze(n, {date}); S.newFrom(n, null, {date}); }), READ_ONLY);
  const m = draft();
  R.allow(() => R.commit(m, () => { S.freeze(m, {date}); S.newFrom(m, null, {date}); }), m);
  assert.deepEqual([R.locked(m), S.list(m).map(e => e.letter + ":" + e.status)], [false, ["A:released"]]);
});

test("a host tells the lock's refusal from any other error and answers it as its own refusal", () => {
  let error;
  try { R.commit(released(), () => {}); } catch (e) { error = e; }
  assert.equal(R.refused(error), true);
  assert.equal(R.refused(Object.assign(Error(error.message), {quiet: true})), false, "the same words from elsewhere are not the lock's");
  // The headless host gives the shape an edit to a released design gets, with the notice once.
  for (const project of [released(), draft()]) {
    const notices = [], h = WaffleAPI.headless(A.clone(project), {info: m => notices.push(m)});
    const proposal = R.locked(project) ? widen(project) : build(project, q => { S.freeze(q, {date}); S.newFrom(q, null, {date}); });
    const count = P.applyChecked(h.project, proposal, {validate: A.validate, edit: fn => h.host.edit(fn)});
    assert.deepEqual([count, notices, h.steps, h.project.revisions ?? []], [0, [READ_ONLY.message], [], project.revisions ?? []]);
  }
});

test("applyChecked refuses a design edit to a released revision with no host and through any host", () => {
  const p = released(), width = track(p).width, proposal = widen(p);
  assert.throws(() => P.applyChecked(p, proposal, {validate: A.validate, trial: false}), READ_ONLY);
  // A host that commits whatever it is given still gets the refusal before anything is written.
  let kept = false;
  assert.throws(() => P.applyChecked(p, proposal, {validate: A.validate, edit: fn => { fn(); kept = true; }}), READ_ONLY);
  assert.deepEqual([track(p).width, kept], [width, false]);
  // A proposal its own checks refuse says why before the lock refuses the write: a released revision is never deleted.
  assert.throws(() => P.applyChecked(p, build(p, q => { q.revisions = []; }), {validate: A.validate, trial: false}), /never deleted/);
  // prepare: the staged path for independent fields commits through the host as well.
  const staged = P.prepare(p, proposal, A.validate);
  assert.ok(staged.validate, "a width change is staged");
  assert.throws(() => staged.apply(fn => fn()), READ_ONLY);
  assert.equal(track(p).width, width);
  // Any other edit is tried on a scratch fork, which is not committed: the commit to the design is what the lock judges.
  const via = {id: A.id(), kind: "via", x: 1, y: 1, diameter: 0.6, drill: 0.3, layer: "Multi", net: "GND"};
  const added = build(p, q => q.documents.find(d => d.kind === "pcb").items.push(via));
  const forked = P.prepare(p, added, A.validate);
  assert.equal(forked.validate, undefined, "adding an object is tried on a fork");
  assert.throws(() => forked.apply(fn => fn()), READ_ONLY);
  assert.equal(p.documents.find(d => d.kind === "pcb").items.some(i => i.id === via.id), false);
});

test("a proposal that releases the revision is refused unless it is applied as reviewed", () => {
  // The lock is judged once the edit is written: the host puts back the copies these leave released.
  const q = draft(), proposal = release(q);
  assert.throws(() => P.applyChecked(A.clone(q), proposal, {validate: A.validate, trial: false}), READ_ONLY);
  const scratch = A.clone(q);
  assert.throws(() => P.prepare(scratch, proposal, A.validate).apply(fn => fn()), READ_ONLY);
  // AI review and Git merge confirm the release first (applyReviewed): it crosses the lock for its own project only.
  assert.ok(P.applyReviewed(q, proposal, {validate: A.validate, edit: fn => fn()}) > 0);
  assert.deepEqual([R.locked(q), R.working(q).letter], [true, "A"]);
  assert.throws(() => P.applyReviewed(q, widen(q), {validate: A.validate, edit: fn => fn()}), READ_ONLY,
    "a reviewed edit never changes a released design");
});

test("a released revision is left as reviewed only for a draft of its own; what stands beside its design may change", () => {
  const reviewed = change => { const p = released(); P.applyReviewed(p, build(p, change), {validate: A.validate, edit: fn => fn()}); return p; };
  assert.deepEqual(R.working(reviewed(q => S.newFrom(q, null, {date}))).letter, "B");
  assert.equal(R.working(reviewed(q => S.setStatus(q, "A", "obsolete"))).status, "obsolete");
  for (const [name, change] of Object.entries({
    reopened: q => { q.revision.status = "draft"; },
    "reopened under a new identity": q => { q.revision = {...q.revision, id: A.id(), status: "draft"}; },
    "no longer tracked": q => { delete q.revision; }}))
    assert.throws(() => reviewed(change), /read-only/, name);
});

test("a refused release leaves the stored chunks and assets with exactly the keys they had", () => {
  // The frozen copy's chunks and the bytes it names are outside the undo journal: the refusal takes them back itself,
  // whether the project had none (the field is set whole) or had some (keys are added to it in place).
  const asset = path => ({[path]: {mediaType: "image/png", data: "iVBORw0KGgo="}});
  const fields = p => ["revisionStore", "revisionAssets"].map(k => [k, Object.hasOwn(p, k), p[k], Object.keys(p[k] || {}).sort().join()]);
  const projects = () => {
    const present = draft();
    R.allow(() => { S.freeze(present, {date}); S.newFrom(present, null, {date}); }, present);
    present.revisionAssets = asset("drop/kept.png");
    assert.ok(Object.keys(present.revisionStore).length, "Rev A's chunks are stored");
    return [["absent", draft()], ["present", present]];
  };
  // A proposal: the store set whole, or chunk by chunk into the store there is (a proposal never writes the assets).
  for (const [name, p] of projects()) {
    const proposal = release(p), before = fields(p);
    assert.ok(proposal.ops.some(o => o.path?.[0] === "revisionStore"), name);
    assert.throws(() => P.applyChecked(p, proposal, {validate: A.validate, trial: false}), /is released and read-only/, name);
    assert.deepEqual(fields(p), before, name + ": the same fields, objects and keys");
  }
  // The commit and the store's own pair, on a release that writes both, in place where they are there.
  for (const [name, p] of projects()) {
    const before = fields(p);
    const releasing = () => { S.freeze(p, {date}); if (p.revisionAssets) Object.assign(p.revisionAssets, asset("drop/new.png")); else p.revisionAssets = asset("drop/new.png"); };
    assert.throws(() => R.commit(p, releasing, S.markChunks(p)), /is released and read-only/, name);
    assert.deepEqual(fields(p), before, name + ": the same fields, objects and keys");
  }
});

test("a design edit on a draft commits", () => {
  const q = draft(), width = track(q).width;
  assert.equal(P.applyChecked(q, widen(q), {validate: A.validate, trial: false}), 1);
  assert.equal(track(q).width, width + 0.1);
});

test("without the revision store a revision edit is refused loudly and any other edit applies; ready() loads the store", () => {
  const MISSING = /changes the board revisions, which needs the revisions model/, lazy = globalThis.WaffleLazy, asked = [];
  const releases = draft(), releasing = release(releases), open = draft(), widening = widen(open), locked = released(), lockedEdit = widen(locked);
  delete globalThis.WaffleRevisionStore;
  globalThis.WaffleLazy = {need: name => { asked.push(name); return "loading"; }};
  try {
    const options = {validate: A.validate, edit: fn => fn()}, before = JSON.stringify(releases);
    for (const [name, refuse] of Object.entries({
      inspect: () => P.inspect(releasing, releases), apply: () => P.apply(releases, releasing), prepare: () => P.prepare(releases, releasing, A.validate),
      checked: () => P.applyChecked(releases, releasing, options), untried: () => P.applyChecked(releases, releasing, {...options, trial: false}),
      reviewed: () => P.applyReviewed(releases, releasing, options), releasesAdded: () => P.releasesAdded(releases, releasing)}))
      assert.throws(refuse, MISSING, name);
    assert.equal(JSON.stringify(releases), before);
    assert.throws(() => P.applyChecked(locked, lockedEdit, options), READ_ONLY);
    assert.equal(P.ready(widening), undefined);
    assert.equal(P.applyChecked(open, widening, options), 1);
    assert.equal(P.applyReviewed(open, widen(open), options), 1);
    assert.equal(P.prepare(open, widen(open), A.validate).apply(fn => { fn(); return 1; }), 1);
    assert.deepEqual(asked, []);
    assert.equal(P.ready(releasing), "loading");
    assert.deepEqual(asked, ["WaffleRevisionStore"]);
  } finally {
    globalThis.WaffleRevisionStore = S;
    if (lazy) globalThis.WaffleLazy = lazy; else delete globalThis.WaffleLazy;
  }
  assert.equal(P.ready(releasing), undefined);
  assert.ok(P.applyReviewed(releases, releasing, {validate: A.validate, edit: fn => fn()}) > 0);
});

test("under Node the revision store loads with proposals", () => {
  const loaded = require("node:child_process").execFileSync(process.execPath, ["-e",
    "require(" + JSON.stringify(appFile("proposal.js")) + "); console.log(typeof WaffleRevisionStore.checkHistory)"], {encoding: "utf8"});
  assert.equal(loaded.trim(), "function");
});

console.log("revision-lock: " + passed + " passed");
