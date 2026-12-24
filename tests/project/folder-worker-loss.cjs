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
for (const name of ["i18n", "zip", "sexpr", "zipjs-deflate", "format-2-models", "format-2-closure", "import-sidecars", "project-archive", "browser-project", "worker-pool", "folder-project-engine", "folder-project"])
  require(paths.appFileFrom(app, name + ".js"));
const {nextFiles, sha} = require("../support/folder-host-rules.cjs");
const {shelf} = require("./folder-drafts.cjs");
globalThis.WafflePref = {get: (name, fallback) => name === "general.autosave" ? false : fallback};
const F = WaffleFormat2, M = WaffleFormat2Model;
const closeWorkers = require("../support/folder-worker.cjs")();

// The next losses, in order: {op, when}. "asked": the worker dies on the request. "answered": it did the work, and its
// answer is lost. then() runs before the session knows.
const losses = [], answered = [];
let live = 0, started = 0;
const script = WaffleWorkerPool.script;
WaffleWorkerPool.script = name => {
  const inner = script(name), last = new Map(), ops = new Map();
  if (name !== "kernel/format2/folder-project-worker.js") return inner;
  let ended = false;
  live++; started++;
  const end = () => { if (!ended) { ended = true; live--; return inner.terminate(); } };
  const outer = {terminate: end, postMessage(message) {
    if (ended) return;
    const loss = message.op && message.op === losses[0]?.op && !(losses[0].skip-- > 0) && losses.shift();
    if (loss?.when === "asked") die(loss); else { if (loss) last.set(message.requestId, loss); if (message.op) ops.set(message.requestId, message.op); inner.postMessage(message); }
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
  let leases = 0;
  const storage = WaffleBrowserProject.create(MANIFEST, start, {temporary: false, async commit(files, next, plan) {
    assert.equal(leases, 0, "the folder is written with no read open");
    const checked = nextFiles({manifest: MANIFEST, plan, read: path => { const row = files.get(path); return row ? Buffer.from(row.bytes) : null; }});
    for (const [path, bytes] of checked) assert.equal(bytes && sha(bytes), next.get(path)?.sha256 ?? null, path);
    await folder.committing?.();
    folder.plans.push(plan);
    folder.files = new Map([...next].map(([path, row]) => [path, row.bytes]));
  }});
  const {host} = storage;
  folder.host = {...host,
    folderReadLease(q) { const lease = host.folderReadLease(q); leases++; return lease; },
    folderRelease(q) { leases--; return host.folderRelease(q); }};
  // Another program writes these files.
  folder.write = async files => {
    const outside = leases;
    leases = 0;
    const done = host.folderCommit({grant: storage.grant, manifest: MANIFEST, plan: Object.entries(files).map(([path, bytes]) =>
      ({path, expected: folder.files.has(path) ? sha(Buffer.from(folder.files.get(path))) : null, data: Buffer.from(bytes).toString("base64")}))});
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

// Lost after the plan is made and before it is written, with a new worker by then: the plan is the lost one's, and the
// write is still what the folder expects.
alike("lost between the plan and the write", async (session, lose) => {
  await readSheet(session);
  draw(session, track("one"));
  answered.length = 0;
  const locks = globalThis.WaffleCollabLock;
  globalThis.WaffleCollabLock = {active: () => true, async beforeSave() {
    globalThis.WaffleCollabLock = locks;
    while (!answered.includes("plan")) await new Promise(resolve => setTimeout(resolve, 1));
    lose();
    await session.designFiles();
  }};
  try { await saved(session); } finally { globalThis.WaffleCollabLock = locks; }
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
  assert.match(snapshot.reason?.message || "", /stopped twice on the same step\. Your changes are still open in this window\..*Out of memory/);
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
for (const [choice, expected] of [["keep", ["first", "one"]], ["disk", ["first", "theirs"]], ["merge", ["first", "one", "theirs"]]])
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
    // (Nothing says who took "theirs" out of a version kept whole: it stays, as in the choice's review.)
    const now = tracks(folder.files);
    if (choice === "keep") assert.ok(now.includes("one") && now.includes("first")); else assert.deepEqual(now, expected);
    await session.close();
  };
checks["a record changed here and by another program is never merged without its saved copy"] = async start => {
  const folder = await open(start), {session} = folder, theirs = redrawn(folder.files, track("first", 7)), {id} = board(session);
  draw(session, track("first", 5));
  lose("plan", "asked", {then: () => folder.write({"Board layout.wpcb": theirs})});
  await assert.rejects(session.save({all: true}));
  await settled(session);
  await assert.rejects(session.resolveConflict(id, "merge"), /same records/);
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
  folder.away = false;
  await session.synchronize([], true);
  if (session.conflicts.has(id)) await session.resolveConflict(id, "keep");
  assert.equal(text(kept), text(folder.files.get("Board layout.wpcb")));
  await saved(session);
  assert.deepEqual(tracks(folder.files), ["first", "one"]);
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
  console.warn = (...args) => { if (!/project worker is replaced/.test(args[0])) warn(...args); };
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
