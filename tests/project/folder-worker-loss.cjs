"use strict";
// A folder project's worker is lost (it ran out of memory, say) at each point of a session's work, and the session goes on
// with another: no edit is lost, Save works without reopening, and the folder has the bytes it has without a loss. The
// workers are the packaged entry on real threads, and the host refuses what the desktop writers refuse.
// (folder-drafts-two-windows.cjs loses the worker at random moments between two windows.)
// Run: node tests/project/folder-worker-loss.cjs [part of a check's name]
if (!globalThis.process?.versions?.node) return;
const assert = require("node:assert/strict");
const path = require("node:path");
const app = path.join(__dirname, "../../app"), paths = require("../support/app-source-paths.cjs");
require("../support/native-cad.cjs");
require("../../app/translator-worker-modules.js");
for (const name of ["i18n", "zip", "zipjs-deflate", "format-2-models", "format-2-closure", "import-sidecars", "project-archive", "browser-project", "worker-pool", "folder-project-engine", "revision-store", "folder-project"])
  require(paths.appFileFrom(app, name + ".js"));
const {nextFiles, sha} = require("../support/folder-host-rules.cjs");
const {shelf} = require("./folder-drafts.cjs");
globalThis.WafflePref = {get: (name, fallback) => name === "general.autosave" ? false : fallback};
const F = WaffleFormat2, M = WaffleFormat2Model;
const closeWorkers = require("../support/folder-worker.cjs")();

// The next losses, in order: {op, when}. "asked": the worker dies on the request. "answered": it did the work, and its
// answer is lost. then() runs before the session knows.
const losses = [], answered = [];
// What kills every worker it is sent to: a function of the request.
let live = 0, started = 0, deadly = null;
const script = WaffleWorkerPool.script;
WaffleWorkerPool.script = name => {
  const inner = script(name), last = new Map(), ops = new Map();
  if (name !== "shell/loader-workers/folder-project-worker.js") return inner;
  let ended = false;
  live++; started++;
  const end = () => { if (!ended) { ended = true; live--; return inner.terminate(); } };
  const outer = {terminate: end, postMessage(message) {
    if (ended) return;
    const loss = message.op && message.op === losses[0]?.op && !(losses[0].skip-- > 0) && losses.shift();
    if (loss?.when === "asked" || message.op && deadly?.(message)) die(loss || {}); else { if (loss) last.set(message.requestId, loss); if (message.op) ops.set(message.requestId, message.op); inner.postMessage(message); }
  }};
  async function die(loss) {
    end();
    await loss.then?.();
    outer.onerror({message: "Out of memory"});
  }
  inner.onmessage = event => {
    const {requestId, ok} = event.data;
    if (ended) return;
    if (typeof ok === "boolean" && last.has(requestId)) { die(last.get(requestId)); return; }
    if (typeof ok === "boolean") answered.push(ops.get(requestId));
    outer.onmessage(event);
  };
  inner.onerror = event => { if (!ended) outer.onerror(event); };
  return outer;
};
const lose = (op, when = "asked", more) => losses.push({op, when, ...more});

const MANIFEST = "Loss.waffle", track = (id, y = 1) => ({id, kind: "track", points: [[0, y], [5, y]], width: 0.2, layer: "Top", net: ""});
// files: path -> bytes, as another program sees the folder.
async function open(start, {drafts = shelf(), lazy} = {}) {
  const folder = {files: new Map(start), plans: [], drafts};
  let leases = 0, writing = false;
  const storage = WaffleBrowserProject.create(MANIFEST, start, {temporary: false, async commit(files, next, plan) {
    assert.equal(leases, 0, "the folder is written with no read open");
    const checked = nextFiles({manifest: MANIFEST, plan, read: path => { const row = files.get(path); return row ? Buffer.from(row.bytes) : null; }});
    for (const [path, bytes] of checked) assert.equal(bytes && sha(bytes), next.get(path)?.sha256 ?? null, path);
    writing = true;
    try { await folder.committing?.(); } finally { writing = false; }
    folder.plans.push(plan);
    folder.files = new Map([...next].map(([path, row]) => [path, row.bytes]));
  }});
  const {host} = storage;
  folder.host = {...host,
    folderReadLease(q) { assert.ok(!writing, "no read opens while the folder is written"); const lease = host.folderReadLease(q); leases++; return lease; },
    folderRelease(q) { leases--; return host.folderRelease(q); }};
  // Another program writes these files (null removes one).
  folder.write = async files => {
    const outside = leases;
    leases = 0;
    const done = host.folderCommit({grant: storage.grant, manifest: MANIFEST, plan: Object.entries(files).map(([path, bytes]) =>
      ({path, expected: folder.files.has(path) ? sha(Buffer.from(folder.files.get(path))) : null, ...(bytes ? {data: Buffer.from(bytes).toString("base64")} : {remove: true})}))
        .sort((a, b) => (a.path === MANIFEST) - (b.path === MANIFEST))});
    leases = outside;
    await done;
    folder.plans.pop();
  };
  folder.session = await WaffleFolderProject.open(storage, {host: folder.host, draftStore: drafts});
  if (!lazy) for (const {id} of folder.session.documents()) await folder.session.ensureDocument(id, {purpose: "test"});
  return folder;
}
const board = session => session.project.documents.find(d => d.kind === "pcb");
const sheet = session => session.project.documents.find(d => d.kind === "schematic");
function draw(session, item, doc = board(session)) {
  doc.items = doc.items.filter(i => i.id !== item.id).concat(item);
  session.record([{id: doc.id, kind: doc.kind, put: [JSON.stringify(item)]}]);
}
const add = (session, doc) => { session.project.documents.push(doc); session.record([{id: doc.id, kind: doc.kind, name: doc.name, owner: doc}]); };
const settled = async session => { do await new Promise(resolve => setTimeout(resolve, 5)); while (session.pendingSync || session.pendingSave); };
const text = bytes => Buffer.from(bytes).toString("utf8");
// (The first save of a sheet names its settings row, at random.)
const NAMED = /(?<="kind":"documentSettings","id":)"[^"]+"/;
const same = (one, two, what) => {
  const read = files => Object.fromEntries([...files].map(([path, bytes]) => [path, path.startsWith("assets/") ? sha(Buffer.from(bytes)) : text(bytes).replace(NAMED, "")]).sort());
  assert.deepEqual(read(one), read(two), what);
};
const tracks = (files, name = "Board layout.wpcb") => [...text(files.get(name)).matchAll(/"kind":"track","id":"([^"]+)"/g)].map(m => m[1]).sort();
// Another program adds a track to the board file, or moves one there.
const redrawn = (files, item) => {
  const file = M.parse(files.get("Board layout.wpcb")), doc = M.document(file, {name: "Board layout"});
  const items = doc.items.filter(i => i.id !== item.id).concat(item);
  return F.serialize(F.applyDelta(file, M.documentEdits(file, doc, {put: items.filter(i => i.id === item.id)})).file);
};

const checks = {};
// The same work with the worker lost and without: the same folder.
const alike = (name, work, ...lost) => checks[name] = async start => {
  const [plain, broken] = [await open(start, {lazy: true}), await open(start, {lazy: true})];
  try {
    await work(plain.session, () => {}, plain);
    await work(broken.session, () => { for (const loss of lost) lose(...loss); }, broken);
    await settled(broken.session);
    assert.ok(!losses.length, "the worker was lost");
    assert.equal(broken.session.readOnly, false);
    same(broken.files, plain.files, name);
    // And the next save goes on from there.
    for (const {session} of [plain, broken]) { draw(session, track("after", 9)); await session.save({all: true}); assert.equal(session.dirty, false); }
    same(broken.files, plain.files, name + ", and the next save");
  } finally { for (const {session} of [plain, broken]) await session.close(); }
};
const saved = async session => { const result = await session.save({all: true}); assert.ok(result.saved !== false && !session.dirty); await settled(session); };
const readSheet = session => session.ensureDocument(session.documents().find(d => d.kind === "schematic").id, {purpose: "test"});

alike("lost while idle, found by a save", async (session, lose) => {
  draw(session, track("one")); lose(); await saved(session);
}, ["plan"]);
alike("lost with its answer to a plan", async (session, lose) => {
  draw(session, track("one")); lose(); await saved(session);
}, ["plan", "answered"]);
alike("lost during the read of a document", async (session, lose) => {
  lose();
  await readSheet(session);
  draw(session, {id: "wire", kind: "wire", points: [[0, 0], [5, 0]]}, sheet(session)); await saved(session);
}, ["owner"]);
alike("lost once a document read is installed", async (session, lose) => {
  lose();
  await readSheet(session);
  draw(session, {id: "wire", kind: "wire", points: [[0, 0], [5, 0]]}, sheet(session)); await saved(session);
}, ["finishRead"]);
alike("lost between the save in the folder and the worker's word of it", async (session, lose) => {
  draw(session, track("one")); lose(); await saved(session);
}, ["accepted"]);
alike("lost with its answer to that word", async (session, lose) => {
  draw(session, track("one")); lose(); await saved(session);
}, ["accepted", "answered"]);
alike("lost at the read of a member written for the first time", async (session, lose) => {
  add(session, {...Waffle.sheet("schematic", "Extra"), id: "extra"}); lose(); await saved(session);
  draw(session, {id: "wire", kind: "wire", points: [[0, 0], [5, 0]]}, session.project.documents.find(d => d.id === "extra")); await saved(session);
}, ["savedOwner"]);
alike("lost at two saves one behind the other", async (session, lose) => {
  draw(session, track("one")); lose();
  const first = session.save({all: true});
  draw(session, track("two", 2));
  await Promise.all([first, session.save({all: true})]);
}, ["accepted"], ["plan"]);
alike("lost again by the next save", async (session, lose) => {
  draw(session, track("one")); lose(); await saved(session);
  draw(session, track("two", 2)); await saved(session);
}, ["plan"], ["plan", "asked", {skip: 1}]);
alike("lost while the design's files are read for a revision", async (session, lose) => {
  await readSheet(session); draw(session, track("one")); lose();
  const {files} = await session.designFiles();
  assert.ok(files.some(f => /"id":"one"/.test(text(f.bytes)))); await saved(session);
}, ["designFiles"]);

// The folder is written while the worker is lost and another request already needs a new one: it starts from what was written.
alike("lost during the write", async (session, lose, folder) => {
  await readSheet(session);
  draw(session, track("one"));
  let asked;
  folder.committing = async () => {
    folder.committing = null;
    lose();
    asked = session.designFiles();
    await new Promise(resolve => setTimeout(resolve, 30));
  };
  await saved(session);
  assert.ok((await asked).files.some(f => /"id":"one"/.test(text(f.bytes))));
}, ["designFiles"]);

// The new worker still reads the folder when the save is ready to write: the write waits for it (the host here refuses).
alike("lost before the write, which waits for the new worker", async (session, lose, folder) => {
  await readSheet(session); draw(session, track("one"));
  answered.length = 0;
  const {folderRead} = folder.host;
  let asked, reading, hookRan = false;
  const priorCollab = globalThis.WaffleKernelHost.provide("collab", {lockingActive: () => true, async beforeSave() {
    hookRan = true;
    globalThis.WaffleKernelHost.provide("collab", priorCollab);
    while (!answered.includes("plan")) await new Promise(resolve => setTimeout(resolve, 1));
    lose();
    const open = losses.length && new Promise(resolve => { reading = resolve; });
    if (open) folder.host.folderRead = async q => { reading(); await new Promise(resolve => setTimeout(resolve, 20)); return folderRead(q); };
    asked = session.designFiles();
    await (open || asked);
  }});
  try { await saved(session); await asked; assert.ok(hookRan, "beforeSave hook ran"); } finally { globalThis.WaffleKernelHost.provide("collab", priorCollab); folder.host.folderRead = folderRead; }
}, ["designFiles"]);

// Lost after the plan is made and before it is written, with a new worker by then: the plan is the lost one's, and the
// write is still what the folder expects.
alike("lost between the plan and the write", async (session, lose) => {
  await readSheet(session);
  draw(session, track("one"));
  answered.length = 0;
  let hookRan = false;
  const priorCollab = globalThis.WaffleKernelHost.provide("collab", {lockingActive: () => true, async beforeSave() {
    hookRan = true;
    globalThis.WaffleKernelHost.provide("collab", priorCollab);
    while (!answered.includes("plan")) await new Promise(resolve => setTimeout(resolve, 1));
    lose();
    await session.designFiles();
  }});
  try { await saved(session); assert.ok(hookRan, "beforeSave hook ran"); } finally { globalThis.WaffleKernelHost.provide("collab", priorCollab); }
}, ["designFiles"]);

checks["a private draft is written"] = async start => {
  const folder = await open(start), {session} = folder;
  draw(session, track("kept"));
  for (const [op, when, y] of [["draftOwners", "asked", 1], ["draftOwners", "answered", 2]]) {
    draw(session, track("kept", y)); lose(op, when);
    await session.flushDrafts({required: true});
    assert.ok(!losses.length);
  }
  const next = await open(start, {drafts: folder.drafts}), [offer] = await next.session.listDrafts();
  assert.ok(offer, "the edits are offered after a crash of the window");
  const {rows} = await folder.drafts.read(offer.head);
  assert.match(JSON.stringify(rows), /\\"id\\":\\"kept\\"|"id":"kept"/);
  await saved(session);
  assert.deepEqual(tracks(folder.files), ["first", "kept"]);
  await next.session.close(); await session.close();
};

for (const [op, when] of [["plan", "asked"], ["plan", "answered"], ["planBinaries", "asked"], ["copy", "asked"], ["aborted", "asked"]])
  checks["Save As with the worker lost at " + op + ", " + when] = async start => {
    const folder = await open(start), {session} = folder;
    draw(session, track("one"));
    const plain = await session.copyTo("Copy.waffle");
    lose(op, when);
    const copy = await session.copyTo("Copy.waffle");
    assert.ok(!losses.length);
    const rows = ({plan}) => plan.map(row => [row.path, sha(Buffer.from(row.bytes ?? (row.data != null ? Buffer.from(row.data, "base64") : row.text)))]).sort();
    assert.deepEqual(rows(copy), rows(plain), "the same copy");
    assert.ok(session.dirty, "the copy leaves the edits here"); await saved(session);
    assert.deepEqual(tracks(folder.files), ["first", "one"]);
    await session.close();
  };

checks["a worker made for one step only says that it stopped, and another try goes on"] = async start => {
  const folder = await open(start), {session} = folder;
  draw(session, track("one"));
  lose("closure");
  await assert.rejects(session.copyTo("Copy.waffle"), /The project worker stopped \(Out of memory\)/);
  assert.ok((await session.copyTo("Copy.waffle")).plan.length); await saved(session);
  await session.close();
};
checks["a step that loses the worker twice fails, and the others go on"] = async start => {
  const folder = await open(start), {session} = folder;
  draw(session, track("one"));
  lose("designFiles"); lose("designFiles");
  const [snapshot, read] = await Promise.allSettled([session.designFiles(), readSheet(session)]);
  assert.match(snapshot.reason?.message || "", /stopped twice on the same step\. If memory is short, close other projects, then try again\..*Out of memory/);
  assert.equal(read.status, "fulfilled", "another request goes on");
  assert.ok(session.dirty && !session.readOnly);
  assert.equal(folder.plans.length, 0);
  lose("plan"); lose("plan");
  await assert.rejects(session.save({all: true}), /stopped twice on the same step/);
  assert.ok(session.dirty && !folder.plans.length, "nothing was written, and the edit is still here");
  await saved(session);
  assert.deepEqual(tracks(folder.files), ["first", "one"]);
  await session.close();
};

checks["a revision frozen and not saved keeps its record IDs"] = async start => {
  const folder = await open(start), {session} = folder;
  // (The worker names the settings row of a new sheet, once.)
  add(session, {...Waffle.sheet("schematic", "Fresh"), id: "fresh"});
  const frozen = (await session.designFiles()).files.find(f => f.path === "Fresh.wsch");
  assert.match(text(frozen.bytes), /"kind":"documentSettings","id":"[^"]+"/);
  lose("plan");
  await saved(session);
  assert.equal(text(folder.files.get("Fresh.wsch")), text(frozen.bytes), "the save has the revision's IDs");
  await session.close();
};

checks["another program's change, found by the new worker, is followed"] = async start => {
  const folder = await open(start), {session} = folder, theirs = redrawn(folder.files, track("theirs", 3));
  lose("designFiles", "asked", {then: () => folder.write({"Board layout.wpcb": theirs})});
  await session.designFiles();
  await settled(session);
  assert.deepEqual(board(session).items.map(i => i.id).sort(), ["first", "theirs"]);
  draw(session, track("one")); await saved(session);
  assert.deepEqual(tracks(folder.files), ["first", "one", "theirs"]);
  await session.close();
};
// (Nothing tells who added "theirs" once the saved copy is lost: it stays in a version kept, and there is no merge.)
for (const [choice, expected] of [["keep", ["first", "one", "theirs"]], ["disk", ["first", "theirs"]]])
  checks["another program's change of a document edited here is reviewed: " + choice] = async start => {
    const folder = await open(start), {session} = folder, theirs = redrawn(folder.files, track("theirs", 3)), {id} = board(session);
    draw(session, track("one"));
    lose("plan", "asked", {then: () => folder.write({"Board layout.wpcb": theirs})});
    await assert.rejects(session.save({all: true}), /changed on disk|Review|Resolve/);
    assert.equal(folder.plans.length, 0, "nothing was written over it");
    assert.equal(text(folder.files.get("Board layout.wpcb")), text(theirs));
    await settled(session);
    assert.ok(session.dirty && session.conflicts.has(id), "it is offered for review");
    assert.ok(board(session).items.some(i => i.id === "one"), "the edit is still here");
    await session.resolveConflict(id, choice);
    if (session.dirty) await saved(session);
    assert.deepEqual(tracks(folder.files), expected);
    await session.close();
  };
checks["a merge is not offered without the saved copy, and never made"] = async start => {
  const folder = await open(start), {session} = folder, theirs = redrawn(folder.files, track("first", 7)), {id} = board(session);
  draw(session, track("first", 5));
  lose("plan", "asked", {then: () => folder.write({"Board layout.wpcb": theirs})});
  await assert.rejects(session.save({all: true}));
  await settled(session);
  assert.equal(session.conflicts.get(id).base, undefined, "the prompt offers no merge (folder-project-ui.js askChanged)");
  await assert.rejects(session.resolveConflict(id, "merge"), /Choose which version to keep/);
  await session.resolveConflict(id, "keep"); await saved(session);
  assert.match(text(folder.files.get("Board layout.wpcb")), /"id":"first".*\[0,5000000\]/);
  await session.close();
};
checks["a project file changed meanwhile is not saved over"] = async start => {
  const folder = await open(start), {session} = folder;
  draw(session, track("one"));
  const other = await open(start);
  add(other.session, {...Waffle.sheet("schematic", "Theirs"), id: "theirs"}); await saved(other.session);
  lose("plan", "asked", {then: () => folder.write(Object.fromEntries(["Theirs.wsch", MANIFEST].map(name => [name, other.files.get(name)])))});
  await saved(session); // (The board alone is written: its file is as it was.)
  await session.synchronize([], true); // (as the host's change event does)
  add(session, {...Waffle.sheet("schematic", "Mine"), id: "mine"}); await saved(session);
  assert.ok(session.documents().some(d => d.id === "theirs") && folder.files.has("Theirs.wsch"), "the other's sheet stays");
  assert.match(text(folder.files.get(MANIFEST)), /Theirs\.wsch[^]*Mine\.wsch|Mine\.wsch[^]*Theirs\.wsch/);
  assert.deepEqual(tracks(folder.files), ["first", "one"]);
  await other.session.close(); await session.close();
};
checks["a file removed meanwhile is not saved over"] = async start => {
  const folder = await open(start), {session} = folder, {id} = board(session);
  draw(session, track("one"));
  const kept = folder.files.get("Board layout.wpcb");
  lose("plan", "asked", {then: () => { folder.away = true; }});
  const {folderRead} = folder.host;
  folder.host.folderRead = q => folder.away && q.paths.includes("Board layout.wpcb") ? {files: []} : folderRead(q);
  await assert.rejects(session.save({all: true}));
  assert.ok(session.dirty && !folder.plans.length && board(session).items.some(i => i.id === "one"));
  await settled(session);
  assert.equal(session.conflicts.get(id).base, undefined, "no saved copy is offered back");
  assert.match(session.conflicts.get(id).message, /missing on disk\. Locate/);
  folder.away = false;
  await session.synchronize([], true);
  if (session.conflicts.has(id)) await session.resolveConflict(id, "keep");
  assert.equal(text(kept), text(folder.files.get("Board layout.wpcb")));
  await saved(session);
  assert.deepEqual(tracks(folder.files), ["first", "one"]);
  await session.close();
};

// A sheet saved for the first time, and changed by another program before the window has its worker's record of it.
const wire = (id, y) => ({id, kind: "wire", points: [[0, y], [5, y]]});
const rewired = (files, ...items) => { const file = M.parse(files.get("Extra.wsch")); return F.serialize(F.applyDelta(file, M.documentEdits(file, M.document(file, {name: "Extra"}), {put: items})).file); };
for (const [op, times, next] of [["accepted", 1, "save"], ["accepted", 1, "activate"], ["savedOwner", 1, "save"], ["savedOwner", 2, "save"]])
  checks["a new sheet changed by another program as the worker is lost at " + op + (times > 1 ? " twice" : "") + ", then " + next] = async start => {
    const folder = await open(start), {session} = folder, here = () => session.project.documents.find(d => d.id === "extra");
    add(session, {...Waffle.sheet("schematic", "Extra"), id: "extra", items: [wire("shared", 1)]});
    for (let n = 1; n < times; n++) lose(op);
    lose(op, "asked", {then: () => folder.write({"Extra.wsch": rewired(folder.files, wire("shared", 7), wire("theirs", 3))})});
    await session.save({all: true});
    while (losses.length) await settled(session); // (The second is found once a new worker is asked.)
    await settled(session);
    draw(session, wire("shared", 5), here()); draw(session, wire("mine", 9), here());
    if (next === "activate") await session.activate("extra"); else await assert.rejects(session.save({all: true}), /save again|try again/);
    await settled(session);
    if (!session.conflicts.size) await session.synchronize([], true);
    assert.ok(session.conflicts.has("extra"), "the change is offered for review");
    assert.match(text(folder.files.get("Extra.wsch")), /"shared".*7000000/, "nothing was written over it");
    await session.flushDrafts({required: true});
    await session.resolveConflict("extra", "keep"); await saved(session);
    const disk = text(folder.files.get("Extra.wsch"));
    for (const found of [/"shared".*5000000/, /"mine"/, /"theirs"/]) assert.match(disk, found);
    assert.deepEqual(here().items.map(i => i.id).sort(), ["mine", "shared", "theirs"]);
    await session.close();
  };
checks["a renamed document whose file changed meanwhile goes into a draft and a revision whole"] = async start => {
  const folder = await open(start), {session} = folder, doc = board(session), theirs = redrawn(folder.files, track("theirs", 3));
  doc.name = "New name"; session.record([{id: doc.id, kind: "pcb", name: doc.name}]); draw(session, track("one"));
  lose("designFiles", "asked", {then: () => folder.write({"Board layout.wpcb": theirs})});
  const {files} = await session.designFiles();
  assert.deepEqual(files.map(f => f.path).filter(path => /wpcb/.test(path)), ["New name.wpcb"]);
  assert.match(text(files.find(f => f.path === "New name.wpcb").bytes), /"id":"one"/);
  await session.flushDrafts({required: true});
  await settled(session);
  assert.ok(session.conflicts.has(doc.id));
  await session.close();
};
checks["a member that cannot be read holds up only its own work"] = async start => {
  const folder = await open(start), {session} = folder, {folderRead} = folder.host;
  draw(session, track("one"));
  let denied = true;
  lose("plan", "asked", {then: () => { folder.host.folderRead = q => { if (denied && q.paths.includes("Schematic.wsch")) throw Error("Permission denied"); return folderRead(q); }; }});
  await saved(session);
  assert.deepEqual(tracks(folder.files), ["first", "one"]);
  await session.flushDrafts({required: true}); await session.designFiles();
  draw(session, wire("wire", 1), sheet(session));
  await assert.rejects(session.save({all: true}));
  assert.ok(session.dirty && !/"wire"/.test(text(folder.files.get("Schematic.wsch"))));
  denied = false;
  await settled(session); await session.synchronize([], true); await saved(session);
  assert.match(text(folder.files.get("Schematic.wsch")), /"id":"wire"/);
  await session.close();
};
checks["a review open for one document leaves the save of another alone"] = async start => {
  const folder = await open(start), {session} = folder, {id} = board(session), other = sheet(session);
  draw(session, track("one"));
  await folder.write({"Board layout.wpcb": redrawn(folder.files, track("theirs", 3))}); await session.synchronize([], true);
  assert.ok(session.conflicts.has(id));
  draw(session, wire("wire", 1), other); lose("plan");
  assert.equal((await session.save({documentId: other.id, only: [other.id]})).saved, true);
  assert.match(text(folder.files.get("Schematic.wsch")), /"id":"wire"/);
  await settled(session);
  await session.resolveConflict(id, "keep"); await saved(session);
  assert.deepEqual(tracks(folder.files), ["first", "one", "theirs"]);
  await session.close();
};
checks["a reload that begins again reads what its first try had to"] = async start => {
  const folder = await open(start), {session} = folder, other = await open(start), land = {name: "R", shapes: [], pads: []};
  const def = {id: "def-r", name: "R", symbol: {shapes: [], pins: []}, footprint: land};
  for (const s of [session, other.session]) {
    s.project.library.push(structuredClone(def)); s.record([{id: def.id, kind: "library", name: def.name, owner: def}]);
    draw(s, {id: "part", kind: "part", ref: "R1", value: "", def: def.id, x: 0, y: 0, angle: 0, layer: "Top", pinNets: {}});
  }
  await saved(session);
  const listed = folder.files.get(MANIFEST), path = [...folder.files.keys()].find(p => p.endsWith(".wlib")), bytes = folder.files.get(path);
  // Another program takes the definition off the list, and puts it back changed.
  await folder.write({[MANIFEST]: Buffer.from(text(listed).split("\n").filter(line => !line.includes('"id":"def-r"')).join("\n")), [path]: null});
  await session.synchronize([MANIFEST]);
  assert.ok(session.getDocumentRef("def-r").unlisted);
  await folder.write({[path]: Buffer.from(text(bytes).replace('"name":"R"', '"name":"R changed"')), [MANIFEST]: listed});
  lose("finishRead");
  await session.synchronize([MANIFEST]); await settled(session);
  assert.ok(!losses.length);
  assert.equal(session.project.library.find(d => d.id === "def-r").name, "R changed");
  await other.session.close(); await session.close();
};

checks["a new sheet nobody changed is not taken for changed, its record lost twice"] = async start => {
  const folder = await open(start), {session} = folder, here = () => session.project.documents.find(d => d.id === "extra");
  add(session, {...Waffle.sheet("schematic", "Extra"), id: "extra", items: [wire("shared", 1)]});
  lose("savedOwner"); lose("savedOwner");
  await session.save({all: true});
  while (losses.length) await settled(session);
  draw(session, wire("mine", 9), here());
  await session.synchronize([], true);
  assert.equal(session.conflicts.size, 0);
  await saved(session);
  assert.match(text(folder.files.get("Extra.wsch")), /"mine"/);
  await session.close();
};
checks["a project of a newer format is read on when its project file changed meanwhile"] = async start => {
  const newer = bytes => Buffer.from(text(bytes).replace(/"formatVersion":"2\.\d+"/, '"formatVersion":"2.9","compatibleWith":"2.0"'));
  const folder = await open(new Map([...start].map(([path, bytes]) => [path, /\.w(affle|pcb|sch)$/.test(path) ? newer(bytes) : bytes])), {lazy: true});
  const {session} = folder, {folderRead} = folder.host, renamed = new Uint8Array(newer(Buffer.from(text(start.get(MANIFEST)).replace('"Loss"', '"Renamed"'))));
  // (The host writes no project of a newer format: the change is in what it reads.)
  lose("owner", "asked", {then: () => { folder.host.folderRead = async q => {
    const read = await folderRead(q);
    return {...read, files: read.files.map(f => f.path === MANIFEST ? {...f, bytes: renamed, length: renamed.length, sha256: sha(Buffer.from(renamed))} : f)};
  }; }});
  const {id} = session.documents().find(d => d.kind === "schematic");
  await session.ensureDocument(id).catch(error => assert.match(error.message, /manifest changed|try again/));
  assert.ok(!losses.length);
  await settled(session); await session.synchronize([], true);
  assert.equal(session.project.name, "Renamed");
  assert.equal((await session.ensureDocument(id)).id, id);
  await session.close();
};

// A file that kills every worker that reads it.
const extra = async session => { add(session, {...Waffle.sheet("schematic", "Extra"), id: "extra"}); await saved(session); return session.project.documents.find(d => d.id === "extra"); };
const wired = (files, item) => { const file = M.parse(files.get("Schematic.wsch")); return F.serialize(F.applyDelta(file, M.documentEdits(file, M.document(file, {name: "Schematic"}), {put: [item]})).file); };
const told = session => { const messages = []; session.on((event, detail) => { if (event === "diagnostic") messages.push(detail.message); }); return messages; };
const boardRead = m => m.op === "owner" && m.ref.path === "Board layout.wpcb";
for (const named of [false, true]) checks["a changed file no worker can read is tried once, and the others are read" + (named ? ", when only it was named" : "")] = async start => {
  const folder = await open(start), {session} = folder, messages = told(session), other = await extra(session);
  try {
    await folder.write({"Board layout.wpcb": redrawn(folder.files, track("theirs", 3)), "Schematic.wsch": wired(folder.files, wire("theirs", 3))});
    deadly = boardRead;
    const before = started, again = async () => { await new Promise(resolve => setTimeout(resolve, 60)); await settled(session); };
    await assert.rejects(session.synchronize(named ? ["Board layout.wpcb"] : [], !named), /^Error: Board layout changed on disk, or could not be read\..*reopen the project.*Out of memory/);
    await again();
    assert.ok(started - before <= 3, "workers started: " + (started - before));
    assert.ok(sheet(session).items.some(i => i.id === "theirs"), "the other changed sheet is read");
    // Work on another sheet goes on, with a worker lost once more, and nothing is read or said again.
    draw(session, wire("mine", 1), other); lose("plan");
    const at = started;
    assert.equal((await session.save({documentId: "extra", only: ["extra"]})).saved, true);
    await again();
    assert.equal(started - at, 1); assert.deepEqual(messages, []);
    // The user saves the board: tried again, and said once.
    draw(session, track("one"));
    await assert.rejects(session.save({all: true}), /^Error: The project was not saved\. Board layout changed on disk, or could not be read\./);
    await again();
    assert.equal(messages.length, 1, messages.join("\n")); assert.match(messages[0], /could not be read/);
    assert.ok(session.dirty && started - at <= 4, "workers started: " + (started - at));
    // The same file asked for again, and a worker that can read it. Then it changes once more.
    deadly = null;
    await session.synchronize(named ? ["Board layout.wpcb"] : [], !named);
    assert.ok(session.conflicts.has(board(session).id));
    await folder.write({"Board layout.wpcb": redrawn(folder.files, track("later", 4))});
    await session.synchronize(["Board layout.wpcb"]);
    await session.resolveConflict(board(session).id, "keep"); await saved(session);
    assert.deepEqual(tracks(folder.files), ["first", "later", "one", "theirs"]);
  } finally { deadly = null; await session.close(); }
};
checks["while a file is left alone, a change on disk reads the changed files and that one"] = async start => {
  const folder = await open(start), {session} = folder, reads = [];
  try {
    for (let n = 0; n < 12; n++) add(session, {...Waffle.sheet("schematic", "More " + n), id: "more" + n});
    await extra(session);
    await folder.write({"Board layout.wpcb": redrawn(folder.files, track("theirs", 3))});
    deadly = boardRead;
    await assert.rejects(session.synchronize(["Board layout.wpcb"]), /could not be read/); await settled(session);
    const {folderRead} = folder.host; folder.host.folderRead = q => { reads.push(...q.paths); return folderRead(q); };
    const before = started;
    await folder.write({"Schematic.wsch": wired(folder.files, wire("theirs", 3))});
    await session.synchronize(["Schematic.wsch"]); await settled(session);
    assert.ok(sheet(session).items.some(i => i.id === "theirs"), "the changed sheet is read");
    assert.deepEqual([...new Set(reads)].sort(), ["Board layout.wpcb", MANIFEST, "Schematic.wsch"]);
    assert.equal(started, before, "the file that was left alone is not tried again");
  } finally { deadly = null; await session.close(); }
};
for (const [when, skip] of [["at once", 0], ["halfway", 1]]) checks["a worker lost while it is given the folder, " + when + ", names what is out of date"] = async start => {
  const folder = await open(start), {session} = folder;
  await extra(session);
  await folder.write({"Board layout.wpcb": redrawn(folder.files, track("theirs", 3)), "Schematic.wsch": wired(folder.files, wire("theirs", 3))});
  lose("owner"); lose("restore", "asked", {skip});
  await assert.rejects(session.synchronize(["Board layout.wpcb"]),
    /^Error: (Schematic, Board layout|Board layout, Schematic) changed on disk, or could not be read\. This window still shows the earlier version\. .*reopen the project to read them again\. The project worker stopped \(Out of memory\)\.$/);
  assert.ok(!losses.length);
  // The next worker reads them.
  await session.synchronize(["Board layout.wpcb"]); await settled(session);
  for (const doc of [board(session), sheet(session)]) assert.ok(doc.items.some(i => i.id === "theirs"), doc.name + " is read");
  // Nothing is out of date: the worker alone is named.
  lose("designFiles"); lose("restore");
  await assert.rejects(session.designFiles(), /^Error: The project worker stopped \(Out of memory\)\.$/);
  await session.close();
};
checks["a save that has no worker says so first, and names a file that is gone as truly as one that changed"] = async start => {
  const folder = await open(start), {session, host} = folder, {folderRead} = host;
  await extra(session);
  draw(session, track("one"));
  await folder.write({"Board layout.wpcb": redrawn(folder.files, track("theirs", 3))});
  host.folderRead = q => { if (q.paths.includes("Extra.wsch")) throw Error("Extra.wsch does not exist"); return folderRead(q); };
  lose("plan"); lose("restore");
  await assert.rejects(session.save({all: true}), /^Error: The project was not saved\. (Board layout, Extra|Extra, Board layout) changed on disk, or could not be read\. .*reopen the project to read them again\./);
  assert.ok(session.dirty); host.folderRead = folderRead; await session.close();
};
checks["of many files that are out of date, three are named"] = async start => {
  const folder = await open(start), {session} = folder;
  for (let n = 0; n < 12; n++) add(session, {...Waffle.sheet("schematic", "More " + n), id: "more" + n});
  await saved(session);
  await folder.write(Object.fromEntries([...folder.files].filter(([path]) => /^More /.test(path)).map(([path, bytes]) => [path, Buffer.from(text(bytes) + "\n")])));
  lose("designFiles"); lose("restore");
  await assert.rejects(session.designFiles(), /^Error: More \d+, More \d+, More \d+ and 9 more changed on disk, or could not be read\./);
  await session.close();
};
checks["each change from outside has the folder read again once, if a worker is lost over it"] = async start => {
  const folder = await open(start), {session} = folder;
  for (const n of [1, 2]) {
    await session.synchronize([], true);
    await folder.write({"Board layout.wpcb": redrawn(folder.files, track("theirs" + n, 3)), "Schematic.wsch": wired(folder.files, wire("theirs" + n, 3))});
    lose("owner");
    await session.synchronize(["Board layout.wpcb"]); await settled(session);
    assert.ok(!losses.length);
    for (const doc of [board(session), sheet(session)]) assert.ok(doc.items.some(i => i.id === "theirs" + n), doc.name + " is read");
  }
  await session.close();
};
checks["an answer about the project settings does not bring up a file that was left alone"] = async start => {
  const folder = await open(start), {session} = folder, {project} = session;
  try {
    project.name = "Mine"; session.record([{id: project.id, kind: "project", settings: WaffleFolderProject.projectSettings(project)}]);
    await folder.write({"Board layout.wpcb": redrawn(folder.files, track("theirs", 3))});
    deadly = boardRead;
    await assert.rejects(session.synchronize([], true), /could not be read/);
    await folder.write({[MANIFEST]: Buffer.from(text(start.get(MANIFEST)).replace('"Loss"', '"Theirs"'))});
    await session.synchronize([MANIFEST]);
    assert.ok(session.conflicts.has(project.id));
    const before = started;
    await session.resolveConflict(project.id, "keep"); await settled(session);
    assert.equal(started, before, "the file is not tried again");
    assert.equal(project.name, "Mine"); assert.ok(!session.conflicts.has(project.id));
  } finally { deadly = null; await session.close(); }
};
// Every request the engine takes (its source is the list, so a new one is tried too), and reads of one kind of file. Every
// worker dies on it after one change from outside: of the board, a sheet, the project file and a new library file. follow:
// with an unsaved draft revision here, so that the window follows the folder.
const ENGINE = require("node:fs").readFileSync(paths.appFileFrom(app, "folder-project-engine.js"), "utf8");
const requests = [...new Set([...ENGINE.slice(ENGINE.indexOf("async function run(")).matchAll(/^ +case "(\w+)":/gm)].map(m => m[1]))];
const fatal = Object.fromEntries(requests.map(op => [op, m => m.op === op]));
for (const [name, kind] of [["a library file", "library"], ["the board", "pcb"], ["a sheet", "schematic"]])
  fatal["reading " + name] = m => m.op === "owner" && m.ref.kind === kind || m.op === "owners" && m.refs.some(ref => ref.kind === kind);
// A folder with a second sheet, and what another program then writes.
let outside;
const changes = start => outside ??= (async () => {
  const first = await open(start); await extra(first.session); await first.session.close();
  const from = first.files, writer = await open(from), {session} = writer, def = {id: "def-r", name: "R", symbol: {shapes: [], pins: []}, footprint: {name: "R", shapes: [], pads: []}};
  session.project.library.push(structuredClone(def)); session.record([{id: def.id, kind: "library", name: "R", owner: def}]);
  draw(session, {id: "part", kind: "part", ref: "R1", value: "", def: def.id, x: 0, y: 0, angle: 0, layer: "Top", pinNets: {}});
  draw(session, wire("theirs", 3), sheet(session)); await saved(session); await session.close();
  const changed = Object.fromEntries([...writer.files].filter(([path, bytes]) => !from.has(path) || text(from.get(path)) !== text(bytes)));
  assert.equal(Object.keys(changed).length, 4);
  return {from, changed};
})();
const watching = new Set(), met = new Set();
for (const follow of [false, true]) for (const [name, kills] of Object.entries(fatal))
  checks["every worker dies on " + name + (follow ? ", following another window" : "") + ": a few workers, then quiet"] = async start => {
    const {from, changed} = await changes(start), {addEventListener} = globalThis;
    globalThis.addEventListener = (event, listener) => { if (event === "folderChanged") watching.add(listener); };
    const folder = await open(from).finally(() => { globalThis.addEventListener = addEventListener; }), {session} = folder, messages = told(session), doc = session.project.documents.find(d => d.id === "extra");
    let killed = 0;
    // One thing done, and all that comes of it.
    const step = async (what, work, most = 2) => {
      const [w, k] = [started, killed]; messages.length = 0;
      const result = await work().then(value => ({value}), error => ({error}));
      for (let at = -1; at !== started;) { at = started; await new Promise(resolve => setTimeout(resolve, 10)); await settled(session); }
      if (result.error) messages.push(result.error.message);
      if (process.env.SHOW) console.log((follow ? "following, " : "") + name, "|", what, "| workers", started - w, "killed", killed - k, "said", messages.length, "|", messages.join(" // ").slice(0, 300));
      assert.ok(started - w <= 6 && messages.length <= most, what + ": " + (started - w) + " workers, said: " + messages.join(" // "));
      return {...result, killed: killed - k};
    };
    try {
      if (follow) {
        session.project.revision = {id: "rev-a", letter: "A", status: "draft"};
        session.record([{id: session.project.id, kind: "project", settings: WaffleFolderProject.projectSettings(session.project)}]); draw(session, track("mine", 8));
      }
      await folder.write(changed);
      deadly = m => kills(m) && killed < 60 && (killed++, met.add(name), true); // (One that never ends is let go, and counted.)
      await step("the change", async () => { for (const watch of watching) watch({detail: {grant: session.grant, seq: 1, paths: Object.keys(changed)}}); await new Promise(resolve => setTimeout(resolve, 0)); }, name === "designFiles" && follow ? 2 : 1);
      await step("a revision", () => session.designFiles());
      await step("a draft", () => session.flushDrafts({required: true}));
      draw(session, wire("wire", 1), doc);
      let done;
      for (let tries = 3; tries-- && !done?.value?.saved;) done = await step("a save", () => session.save(follow ? {all: true} : {documentId: "extra", only: ["extra"]}));
      // (Following, a save is of everything: it can be refused, for what was not read.)
      if (!done.killed) assert.ok(done.value?.saved || follow && /could not be read|Save a copy|Resolve the/.test(done.error?.message), "the other sheet is not saved: " + (done.error?.message || JSON.stringify(done.value)));
      await step("Save As", () => session.copyTo("Copy.waffle"));
    } finally { deadly = null; watching.clear(); await session.close(); }
  };
checks["a project file no worker can read is tried once"] = async start => {
  const folder = await open(start), {session} = folder, messages = told(session);
  try {
    await folder.write({[MANIFEST]: Buffer.from(text(start.get(MANIFEST)).replace('"Loss"', '"Renamed"')), "Schematic.wsch": wired(folder.files, wire("theirs", 3))});
    deadly = m => m.op === "manifest";
    const before = started;
    await assert.rejects(session.synchronize([], true), /stopped twice/);
    lose("designFiles"); // (Another worker is lost over something else: it does not set the reload off again.)
    for (let n = 0; n < 3; n++) { await session.designFiles().catch(() => {}); await new Promise(resolve => setTimeout(resolve, 30)); await settled(session); }
    assert.ok(!losses.length && started - before <= 4, "workers started: " + (started - before)); assert.deepEqual(messages, []);
    deadly = null;
    await session.synchronize([MANIFEST]); await settled(session);
    assert.equal(session.project.name, "Renamed");
    assert.ok(sheet(session).items.some(i => i.id === "theirs"));
  } finally { deadly = null; await session.close(); }
};
for (const which of ["Schematic.wsch", ""]) checks["Save As once " + (which ? "a file" : "the folder") + " can be read again"] = async start => {
  const folder = await open(start), {session} = folder, {folderRead} = folder.host;
  let denied = false;
  folder.host.folderRead = q => { if (denied && (!which || q.paths.includes(which))) throw Error("The file is in use"); return folderRead(q); };
  draw(session, track("one"));
  lose("designFiles", "asked", {then: () => { denied = true; }});
  await session.designFiles().catch(() => {}); await settled(session);
  denied = false;
  draw(session, wire("wire", 1), sheet(session));
  const {plan} = await session.copyTo("Copy.waffle");
  assert.ok(plan.length); assert.equal(session.conflicts.size, 0);
  await saved(session);
  await session.close();
};
checks["of two requests waiting at once, only the one that loses the worker twice fails"] = async start => {
  const folder = await open(start), {session} = folder;
  draw(session, track("one"));
  lose("designFiles"); lose("designFiles");
  const [snapshot, owners] = await Promise.allSettled([session.designFiles(), session.savedOwners()]);
  assert.match(snapshot.reason?.message || "", /stopped twice/);
  assert.equal(owners.status, "fulfilled", owners.reason?.message);
  await session.close();
};
checks["a document deleted here and changed there is left out of a revision and a draft"] = async start => {
  const folder = await open(start), {session} = folder, gone = sheet(session);
  session.project.documents = session.project.documents.filter(d => d !== gone);
  session.record([{id: gone.id, kind: gone.kind, deleted: true}]);
  lose("designFiles", "asked", {then: () => folder.write({"Schematic.wsch": wired(folder.files, wire("theirs", 3))})});
  const {files} = await session.designFiles();
  assert.ok(!files.some(f => f.path === "Schematic.wsch"));
  await session.flushDrafts({required: true}); await settled(session);
  await session.close();
};

checks["the window closes during a restart"] = async start => {
  for (const op of ["restore", "plan"]) {
    const folder = await open(start), {session} = folder;
    draw(session, track("one"));
    const {folderRead} = folder.host;
    let entered, go;
    const reading = new Promise(resolve => { entered = resolve; }), gate = new Promise(resolve => { go = resolve; });
    lose("designFiles", "asked", {then: () => { folder.host.folderRead = async q => { entered(); await gate; return folderRead(q); }; }});
    const asked = session.designFiles().then(() => "done", error => error.name);
    await reading;                                             // the new worker is being given the folder's files
    if (op === "plan") folder.host.folderRead = folderRead;
    const closing = session.close();
    go();
    await closing;
    assert.equal(await asked, "AbortError");
    await settled({});
    assert.equal(live, 0, "no worker is left");
  }
};
checks["a folder that cannot be read during a restart fails the step, and the next one tries again"] = async start => {
  const folder = await open(start), {session} = folder, {folderReadLease} = folder.host;
  draw(session, track("one"));
  lose("designFiles", "asked", {then: () => { folder.host.folderReadLease = () => { throw Error("The folder is not available."); }; }});
  await assert.rejects(session.designFiles(), /folder is not available/);
  assert.ok(session.dirty && !session.readOnly);
  folder.host.folderReadLease = folderReadLease;
  await saved(session);
  assert.deepEqual(tracks(folder.files), ["first", "one"]);
  await session.close();
};

require("../support/async-suite.cjs")(async () => {
  const {warn} = console, unhandled = [];
  console.warn = (...args) => { if (!/^A background worker was lost \(project worker\)/.test(args[0])) warn(...args); };
  process.on("unhandledRejection", error => unhandled.push(error));
  try {
    const project = Waffle.project("Loss"), layout = project.documents.find(d => d.kind === "pcb");
    layout.items.push(track("first", 0));
    const {files} = M.fromEditor(project, {entryDocument: layout.id});
    const start = new Map(files.map(({path, file}) => [path, F.serialize(file)]));
    const only = process.argv[2], names = Object.keys(checks).filter(name => !only || name.includes(only));
    const failed = [];
    for (const name of names) {
      losses.length = 0;
      let timer;
      try {
        await Promise.race([checks[name](start), new Promise((_, reject) => { timer = setTimeout(() => reject(Error("it did not finish")), 20000); })]);
        assert.deepEqual(unhandled.splice(0).map(e => e.message), [], "no rejection is left unhandled");
      } catch (error) { failed.push(name); console.log("FAIL " + name + ": " + (process.env.DEBUG ? error.stack : error.message.split("\n")[0])); }
      clearTimeout(timer);
    }
    assert.deepEqual(failed, [], "every check passes");
    console.log("folder-worker-loss: ok (" + names.length + " checks, " + started + " workers)");
  } finally { console.warn = warn; WaffleWorkerPool.script = script; await closeWorkers(); }
}, {exit: true});
