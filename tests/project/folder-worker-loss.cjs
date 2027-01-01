"use strict";
// Folder worker loss at every point of a session's work: real worker threads + desktop host rules.
if (!globalThis.process?.versions?.node) return; const assert = require("node:assert/strict"), fs = require("node:fs");
const H = require("../support/project-test.cjs"), {loadApp, withGlobals, boardOf, sheetOf, track, wire, shelf} = H; require("../support/native-cad.cjs");
loadApp("i18n", "zip", "zipjs-deflate", "format-2-models", "@folder", "worker-pool", "revision-store"); const {nextFiles, sha} = require("../support/folder-host-rules.cjs");
globalThis.WafflePref = {get: (n, fb) => n === "general.autosave" ? false : fb}; const F = WaffleFormat2, M = WaffleFormat2Model, closeWorkers = require("../support/folder-worker.cjs")();
const B = "Board layout.wpcb", S = "Schematic.wsch", E = "Extra.wsch", MANIFEST = "Loss.waffle"; const losses = [], answered = []; let live = 0, started = 0, deadly = null;
const script = WaffleWorkerPool.script;
WaffleWorkerPool.script = name => {
  const inner = script(name), last = new Map(), ops = new Map(); if (name !== "shell/loader-workers/folder-project-worker.js") return inner; let ended = false; live++; started++;
  const end = () => { if (!ended) { ended = true; live--; return inner.terminate(); } };
  const die = async loss => { end(); await loss.then?.(); outer.onerror({message: "Out of memory"}); };
  const outer = {terminate: end, postMessage(m) {
    if (ended) return; const loss = m.op && m.op === losses[0]?.op && !(losses[0].skip-- > 0) && losses.shift();
    if (loss?.when === "asked" || m.op && deadly?.(m)) die(loss || {});
    else { if (loss) last.set(m.requestId, loss); if (m.op) ops.set(m.requestId, m.op); inner.postMessage(m); }
  }};
  inner.onmessage = ev => {
    const {requestId, ok} = ev.data; if (ended) return; if (typeof ok === "boolean" && last.has(requestId)) return die(last.get(requestId));
    if (typeof ok === "boolean") answered.push(ops.get(requestId)); outer.onmessage(ev);
  };
  inner.onerror = ev => { if (!ended) outer.onerror(ev); }; return outer;
};
const lose = (op, when = "asked", more) => losses.push({op, when, ...more}), text = b => Buffer.from(b).toString("utf8"); const NAMED = /(?<="kind":"documentSettings","id":)"[^"]+"/;
const same = (one, two, what) => {
  const rd = f => Object.fromEntries([...f].map(([p, b]) => [p, p.startsWith("assets/") ? sha(Buffer.from(b)) : text(b).replace(NAMED, "")]).sort());
  assert.deepEqual(rd(one), rd(two), what);
};
const tracks = (files, n = B) => [...text(files.get(n)).matchAll(/"kind":"track","id":"([^"]+)"/g)].map(m => m[1]).sort();
const editFile = (files, name, docName, items) => { const f = M.parse(files.get(name)); return F.serialize(F.applyDelta(f, M.documentEdits(f, M.document(f, {name: docName}), {put: items})).file); };
const redrawn = (f, i) => editFile(f, B, "Board layout", [i]), wired = (f, i) => editFile(f, S, "Schematic", [i]), rewired = (f, ...xs) => editFile(f, E, "Extra", xs);
const shDoc = (id, name, items) => ({...Waffle.sheet("schematic", name), id, ...(items && {items})});
async function open(start, {drafts = shelf(), lazy} = {}) {
  const folder = {files: new Map(start), plans: [], drafts}; let leases = 0, writing = false;
  const storage = WaffleBrowserProject.create(MANIFEST, start, {temporary: false, async commit(files, next, plan) {
    assert.equal(leases, 0);
    for (const [p, b] of nextFiles({manifest: MANIFEST, plan, read: p => files.has(p) ? Buffer.from(files.get(p).bytes) : null})) assert.equal(b && sha(b), next.get(p)?.sha256 ?? null, p);
    writing = true; try { await folder.committing?.(); } finally { writing = false; }
    folder.plans.push(plan); folder.files = new Map([...next].map(([p, r]) => [p, r.bytes]));
  }});
  const {host} = storage;
  folder.host = {...host, folderReadLease(q) { assert.ok(!writing); leases++; return host.folderReadLease(q); }, folderRelease(q) { leases--; return host.folderRelease(q); }};
  folder.write = async files => {
    const outside = leases; leases = 0;
    const plan = Object.entries(files).map(([p, b]) => ({path: p, expected: folder.files.has(p) ? sha(Buffer.from(folder.files.get(p))) : null,
      ...(b ? {data: Buffer.from(b).toString("base64")} : {remove: true})})).sort((a, b) => (a.path === MANIFEST) - (b.path === MANIFEST));
    const done = host.folderCommit({grant: storage.grant, manifest: MANIFEST, plan}); leases = outside; await done; folder.plans.pop();
  };
  folder.session = await WaffleFolderProject.open(storage, {host: folder.host, draftStore: drafts});
  if (!lazy) for (const {id} of folder.session.documents()) await folder.session.ensureDocument(id, {purpose: "test"}); return folder;
}
const board = s => boardOf(s.project), sheet = s => sheetOf(s.project), docBy = (s, id) => s.project.documents.find(d => d.id === id);
const draw = (s, item, doc = board(s)) => { doc.items = doc.items.filter(i => i.id !== item.id).concat(item); s.record([{id: doc.id, kind: doc.kind, put: [JSON.stringify(item)]}]); };
const add = (s, doc) => { s.project.documents.push(doc); s.record([{id: doc.id, kind: doc.kind, name: doc.name, owner: doc}]); };
const settled = async s => { do await H.tick(5); while (s.pendingSync || s.pendingSave); };
const saved = async s => { assert.ok((await s.save({all: true})).saved !== false && !s.dirty); await settled(s); };
const readSheet = s => s.ensureDocument(s.documents().find(d => d.kind === "schematic").id, {purpose: "test"});
const extra = async s => { add(s, shDoc("extra", "Extra")); await saved(s); return docBy(s, "extra"); };
const told = s => { const m = []; s.on((ev, d) => { if (ev === "diagnostic") m.push(d.message); }); return m; };
const withOpen = (fn, opts) => async start => { const f = await open(start, opts); try { await fn(f, start); } finally { deadly = null; await f.session.close(); } };
const DEF_R = {id: "def-r", name: "R", symbol: {shapes: [], pins: []}, footprint: {name: "R", shapes: [], pads: []}};
const PART_R = {id: "part", kind: "part", ref: "R1", value: "", def: "def-r", x: 0, y: 0, angle: 0, layer: "Top", pinNets: {}}; const checks = {};
const alike = (name, work, ...lost) => checks[name] = async start => {
  const [plain, broken] = [await open(start, {lazy: true}), await open(start, {lazy: true})];
  try {
    await work(plain.session, () => {}, plain); await work(broken.session, () => { for (const l of lost) lose(...l); }, broken);
    await settled(broken.session); assert.ok(!losses.length && !broken.session.readOnly); same(broken.files, plain.files, name);
    for (const {session} of [plain, broken]) { draw(session, track("after", 9)); await saved(session); } same(broken.files, plain.files, name + " next save");
  } finally { for (const {session} of [plain, broken]) await session.close(); }
};
for (const [name, ...lost] of [["idle/save", ["plan"]], ["plan answer", ["plan", "answered"]], ["between save/accepted", ["accepted"]], ["accepted answer", ["accepted", "answered"]]])
  alike("lost " + name, async (s, l) => { draw(s, track("one", 1)); l(); await saved(s); }, ...lost);
for (const [name, op] of [["during read", "owner"], ["after read install", "finishRead"]])
  alike("lost " + name, async (s, l) => { l(); await readSheet(s); draw(s, wire("wire"), sheet(s)); await saved(s); }, [op]);
alike("lost at first-written member read", async (s, l) => { add(s, shDoc("extra", "Extra")); l(); await saved(s); draw(s, wire("wire"), docBy(s, "extra")); await saved(s); }, ["savedOwner"]);
alike("lost at two sequential saves", async (s, l) => {
  draw(s, track("one", 1)); l(); const first = s.save({all: true}); draw(s, track("two", 2)); await Promise.all([first, s.save({all: true})]);
}, ["accepted"], ["plan"]);
alike("lost again by next save", async (s, l) => { draw(s, track("one", 1)); l(); await saved(s); draw(s, track("two", 2)); await saved(s); }, ["plan"], ["plan", "asked", {skip: 1}]);
alike("lost during designFiles", async (s, l) => {
  await readSheet(s); draw(s, track("one", 1)); l(); assert.ok((await s.designFiles()).files.some(f => /"id":"one"/.test(text(f.bytes)))); await saved(s);
}, ["designFiles"]);
alike("lost during write", async (s, l, f) => {
  await readSheet(s); draw(s, track("one", 1)); let asked; f.committing = async () => { f.committing = null; l(); asked = s.designFiles(); await H.tick(30); };
  await saved(s); assert.ok((await asked).files.some(f => /"id":"one"/.test(text(f.bytes))));
}, ["designFiles"]);
for (const waitForNew of [true, false])
  alike(waitForNew ? "lost before write waits for new worker" : "lost between plan and write", async (s, l, f) => {
    await readSheet(s); draw(s, track("one", 1)); answered.length = 0; const {folderRead} = f.host; let asked, reading, hookRan = false;
    const priorCollab = globalThis.WaffleKernelHost.provide("collab", {lockingActive: () => true, async beforeSave() {
      hookRan = true; globalThis.WaffleKernelHost.provide("collab", priorCollab);
      while (!answered.includes("plan")) await H.tick(1); l();
      if (waitForNew) {
        const openP = losses.length && new Promise(r => { reading = r; }); if (openP) f.host.folderRead = async q => { reading(); await H.tick(20); return folderRead(q); };
        asked = s.designFiles(); await (openP || asked);
      } else await s.designFiles();
    }});
    try { await saved(s); await asked; assert.ok(hookRan, "beforeSave hook ran"); } finally { globalThis.WaffleKernelHost.provide("collab", priorCollab); f.host.folderRead = folderRead; }
  }, ["designFiles"]);
checks["private draft written"] = withOpen(async (f, start) => {
  const {session} = f; draw(session, track("kept", 1));
  for (const [op, when, y] of [["draftOwners", "asked", 1], ["draftOwners", "answered", 2]]) {
    draw(session, track("kept", y)); lose(op, when); await session.flushDrafts({required: true}); assert.ok(!losses.length);
  }
  const next = await open(start, {drafts: f.drafts}), [offer] = await next.session.listDrafts();
  assert.ok(offer); assert.match(JSON.stringify((await f.drafts.read(offer.head)).rows), /\\"id\\":\\"kept\\"|"id":"kept"/);
  await saved(session); assert.deepEqual(tracks(f.files), ["first", "kept"]); await next.session.close();
});
for (const [op, when] of [["plan", "asked"], ["plan", "answered"], ["planBinaries", "asked"], ["copy", "asked"], ["aborted", "asked"]])
  checks["Save As lost at " + op + " " + when] = withOpen(async f => {
    const {session} = f; draw(session, track("one", 1)); const plain = await session.copyTo("Copy.waffle");
    lose(op, when); const copy = await session.copyTo("Copy.waffle"); assert.ok(!losses.length);
    const rows = ({plan}) => plan.map(r => [r.path, sha(Buffer.from(r.bytes ?? (r.data != null ? Buffer.from(r.data, "base64") : r.text)))]).sort();
    assert.deepEqual(rows(copy), rows(plain)); assert.ok(session.dirty); await saved(session); assert.deepEqual(tracks(f.files), ["first", "one"]);
  });
checks["one-step worker fails and retry succeeds"] = withOpen(async f => {
  draw(f.session, track("one", 1)); lose("closure"); await assert.rejects(f.session.copyTo("Copy.waffle"), /The project worker stopped \(Out of memory\)/);
  assert.ok((await f.session.copyTo("Copy.waffle")).plan.length); await saved(f.session);
});
checks["step losing worker twice fails while others go on"] = withOpen(async f => {
  const {session} = f; draw(session, track("one", 1)); lose("designFiles"); lose("designFiles"); const [snap, rd] = await Promise.allSettled([session.designFiles(), readSheet(session)]);
  assert.match(snap.reason?.message || "", /stopped twice on the same step\. If memory is short, close other projects, then try again\..*Out of memory/);
  assert.ok(rd.status === "fulfilled" && session.dirty && !session.readOnly && !f.plans.length);
  lose("plan"); lose("plan"); await assert.rejects(session.save({all: true}), /stopped twice on the same step/);
  assert.ok(session.dirty && !f.plans.length); await saved(session); assert.deepEqual(tracks(f.files), ["first", "one"]);
});
checks["unsaved frozen revision keeps record IDs"] = withOpen(async f => {
  add(f.session, shDoc("fresh", "Fresh")); const frozen = (await f.session.designFiles()).files.find(x => x.path === "Fresh.wsch");
  assert.match(text(frozen.bytes), /"kind":"documentSettings","id":"[^"]+"/); lose("plan"); await saved(f.session); assert.equal(text(f.files.get("Fresh.wsch")), text(frozen.bytes));
});
checks["outside change found by new worker is followed"] = withOpen(async f => {
  const {session} = f; lose("designFiles", "asked", {then: () => f.write({[B]: redrawn(f.files, track("theirs", 3))})});
  await session.designFiles(); await settled(session); assert.deepEqual(board(session).items.map(i => i.id).sort(), ["first", "theirs"]);
  draw(session, track("one", 1)); await saved(session); assert.deepEqual(tracks(f.files), ["first", "one", "theirs"]);
});
for (const [choice, expected] of [["keep", ["first", "one", "theirs"]], ["disk", ["first", "theirs"]]])
  checks["outside change on edited doc reviewed: " + choice] = withOpen(async f => {
    const {session} = f, theirs = redrawn(f.files, track("theirs", 3)), {id} = board(session); draw(session, track("one", 1)); lose("plan", "asked", {then: () => f.write({[B]: theirs})});
    await assert.rejects(session.save({all: true}), /changed on disk|Review|Resolve/); assert.ok(!f.plans.length && text(f.files.get(B)) === text(theirs));
    await settled(session); assert.ok(session.dirty && session.conflicts.has(id) && board(session).items.some(i => i.id === "one"));
    await session.resolveConflict(id, choice); if (session.dirty) await saved(session); assert.deepEqual(tracks(f.files), expected);
  });
checks["no merge without saved copy"] = withOpen(async f => {
  const {session} = f, {id} = board(session); draw(session, track("first", 5)); lose("plan", "asked", {then: () => f.write({[B]: redrawn(f.files, track("first", 7))})});
  await assert.rejects(session.save({all: true})); await settled(session); assert.equal(session.conflicts.get(id).base, undefined);
  await assert.rejects(session.resolveConflict(id, "merge"), /Choose which version to keep/);
  await session.resolveConflict(id, "keep"); await saved(session); assert.match(text(f.files.get(B)), /"id":"first".*\[0,5000000\]/);
});
checks["changed manifest not saved over"] = withOpen(async (f, start) => {
  const {session} = f, other = await open(start); draw(session, track("one", 1)); add(other.session, shDoc("theirs", "Theirs")); await saved(other.session);
  lose("plan", "asked", {then: () => f.write(Object.fromEntries(["Theirs.wsch", MANIFEST].map(n => [n, other.files.get(n)])))});
  await saved(session); await session.synchronize([], true); add(session, shDoc("mine", "Mine")); await saved(session);
  assert.ok(session.documents().some(d => d.id === "theirs") && f.files.has("Theirs.wsch"));
  assert.match(text(f.files.get(MANIFEST)), /Theirs\.wsch[^]*Mine\.wsch|Mine\.wsch[^]*Theirs\.wsch/); assert.deepEqual(tracks(f.files), ["first", "one"]); await other.session.close();
});
checks["removed file not saved over"] = withOpen(async f => {
  const {session} = f, {id} = board(session), kept = f.files.get(B), {folderRead} = f.host; draw(session, track("one", 1)); lose("plan", "asked", {then: () => { f.away = true; }});
  f.host.folderRead = q => f.away && q.paths.includes(B) ? {files: []} : folderRead(q);
  await assert.rejects(session.save({all: true})); assert.ok(session.dirty && !f.plans.length && board(session).items.some(i => i.id === "one"));
  await settled(session); assert.equal(session.conflicts.get(id).base, undefined); assert.match(session.conflicts.get(id).message, /missing on disk\. Locate/);
  f.away = false; await session.synchronize([], true); if (session.conflicts.has(id)) await session.resolveConflict(id, "keep");
  assert.equal(text(kept), text(f.files.get(B))); await saved(session); assert.deepEqual(tracks(f.files), ["first", "one"]);
});
for (const [op, times, next] of [["accepted", 1, "save"], ["accepted", 1, "activate"], ["savedOwner", 1, "save"], ["savedOwner", 2, "save"]])
  checks["new sheet changed outside at " + op + " x" + times + " -> " + next] = withOpen(async f => {
    const {session} = f, here = () => docBy(session, "extra"); add(session, shDoc("extra", "Extra", [wire("shared", 1)])); for (let n = 1; n < times; n++) lose(op);
    lose(op, "asked", {then: () => f.write({[E]: rewired(f.files, wire("shared", 7), wire("theirs", 3))})});
    await session.save({all: true}); while (losses.length) await settled(session); await settled(session); draw(session, wire("shared", 5), here()); draw(session, wire("mine", 9), here());
    if (next === "activate") await session.activate("extra"); else await assert.rejects(session.save({all: true}), /save again|try again/);
    await settled(session); if (!session.conflicts.size) await session.synchronize([], true);
    assert.ok(session.conflicts.has("extra")); assert.match(text(f.files.get(E)), /"shared".*7000000/);
    await session.flushDrafts({required: true}); await session.resolveConflict("extra", "keep"); await saved(session);
    const disk = text(f.files.get(E)); for (const pat of [/"shared".*5000000/, /"mine"/, /"theirs"/]) assert.match(disk, pat);
    assert.deepEqual(here().items.map(i => i.id).sort(), ["mine", "shared", "theirs"]);
  });
checks["renamed doc changed outside goes into draft & revision"] = withOpen(async f => {
  const {session} = f, doc = board(session); doc.name = "New name"; session.record([{id: doc.id, kind: "pcb", name: doc.name}]); draw(session, track("one", 1));
  lose("designFiles", "asked", {then: () => f.write({[B]: redrawn(f.files, track("theirs", 3))})}); const {files} = await session.designFiles();
  assert.deepEqual(files.map(x => x.path).filter(p => /wpcb/.test(p)), ["New name.wpcb"]); assert.match(text(files.find(x => x.path === "New name.wpcb").bytes), /"id":"one"/);
  await session.flushDrafts({required: true}); await settled(session); assert.ok(session.conflicts.has(doc.id));
});
checks["unreadable member only blocks itself"] = withOpen(async f => {
  const {session} = f, {folderRead} = f.host; draw(session, track("one", 1)); let denied = true;
  lose("plan", "asked", {then: () => { f.host.folderRead = q => { if (denied && q.paths.includes(S)) throw Error("Permission denied"); return folderRead(q); }; }});
  await saved(session); assert.deepEqual(tracks(f.files), ["first", "one"]); await session.flushDrafts({required: true}); await session.designFiles();
  draw(session, wire("wire", 1), sheet(session)); await assert.rejects(session.save({all: true})); assert.ok(session.dirty && !/"wire"/.test(text(f.files.get(S))));
  denied = false; await settled(session); await session.synchronize([], true); await saved(session); assert.match(text(f.files.get(S)), /"id":"wire"/);
});
checks["open review leaves other doc save alone"] = withOpen(async f => {
  const {session} = f, {id} = board(session), other = sheet(session); draw(session, track("one", 1));
  await f.write({[B]: redrawn(f.files, track("theirs", 3))}); await session.synchronize([], true); assert.ok(session.conflicts.has(id));
  draw(session, wire("wire", 1), other); lose("plan"); assert.equal((await session.save({documentId: other.id, only: [other.id]})).saved, true);
  assert.match(text(f.files.get(S)), /"id":"wire"/);
  await settled(session); await session.resolveConflict(id, "keep"); await saved(session); assert.deepEqual(tracks(f.files), ["first", "one", "theirs"]);
});
checks["restarted reload reads what first try needed"] = withOpen(async (f, start) => {
  const {session} = f, other = await open(start);
  for (const s of [session, other.session]) { s.project.library.push(structuredClone(DEF_R)); s.record([{id: "def-r", kind: "library", name: "R", owner: DEF_R}]); draw(s, PART_R); }
  await saved(session); const listed = f.files.get(MANIFEST), lp = [...f.files.keys()].find(p => p.endsWith(".wlib")), bytes = f.files.get(lp);
  await f.write({[MANIFEST]: Buffer.from(text(listed).split("\n").filter(l => !l.includes('"id":"def-r"')).join("\n")), [lp]: null});
  await session.synchronize([MANIFEST]); assert.ok(session.getDocumentRef("def-r").unlisted);
  await f.write({[lp]: Buffer.from(text(bytes).replace('"name":"R"', '"name":"R changed"')), [MANIFEST]: listed});
  lose("finishRead"); await session.synchronize([MANIFEST]); await settled(session);
  assert.ok(!losses.length && session.project.library.find(d => d.id === "def-r").name === "R changed"); await other.session.close();
});
checks["unchanged new sheet not taken for changed"] = withOpen(async f => {
  const {session} = f; add(session, shDoc("extra", "Extra", [wire("shared", 1)]));
  lose("savedOwner"); lose("savedOwner"); await session.save({all: true}); while (losses.length) await settled(session);
  draw(session, wire("mine", 9), docBy(session, "extra")); await session.synchronize([], true); assert.equal(session.conflicts.size, 0);
  await saved(session); assert.match(text(f.files.get(E)), /"mine"/);
});
checks["newer format continues when manifest changed"] = async start => {
  const newer = b => Buffer.from(text(b).replace(/"formatVersion":"2\.\d+"/, '"formatVersion":"2.9","compatibleWith":"2.0"'));
  const f = await open(new Map([...start].map(([p, b]) => [p, /\.w(affle|pcb|sch)$/.test(p) ? newer(b) : b])), {lazy: true});
  try {
    const {session} = f, {folderRead} = f.host, renamed = new Uint8Array(newer(Buffer.from(text(start.get(MANIFEST)).replace('"Loss"', '"Renamed"'))));
    lose("owner", "asked", {then: () => { f.host.folderRead = async q => {
      const r = await folderRead(q); return {...r, files: r.files.map(x => x.path === MANIFEST ? {...x, bytes: renamed, length: renamed.length, sha256: sha(Buffer.from(renamed))} : x)};
    }; }});
    const {id} = session.documents().find(d => d.kind === "schematic"); await session.ensureDocument(id).catch(e => assert.match(e.message, /manifest changed|try again/));
    assert.ok(!losses.length); await settled(session); await session.synchronize([], true);
    assert.deepEqual([session.project.name, (await session.ensureDocument(id)).id], ["Renamed", id]);
  } finally { await f.session.close(); }
};
const boardRead = m => m.op === "owner" && m.ref.path === B;
for (const named of [false, true]) checks["unreadable changed file tried once" + (named ? " (named)" : "")] = withOpen(async f => {
  const {session} = f, messages = told(session), other = await extra(session); await f.write({[B]: redrawn(f.files, track("theirs", 3)), [S]: wired(f.files, wire("theirs", 3))});
  deadly = boardRead; const before = started, again = async () => { await H.tick(60); await settled(session); };
  await assert.rejects(session.synchronize(named ? [B] : [], !named), /^Error: Board layout changed on disk, or could not be read\..*reopen the project.*Out of memory/);
  await again(); assert.ok(started - before <= 3 && sheet(session).items.some(i => i.id === "theirs")); draw(session, wire("mine", 1), other); lose("plan"); const at = started;
  assert.equal((await session.save({documentId: "extra", only: ["extra"]})).saved, true); await again(); assert.deepEqual([started - at, messages], [1, []]);
  draw(session, track("one", 1)); await assert.rejects(session.save({all: true}), /^Error: The project was not saved\. Board layout changed on disk, or could not be read\./);
  await again(); assert.ok(messages.length === 1 && /could not be read/.test(messages[0]) && session.dirty && started - at <= 4);
  deadly = null; await session.synchronize(named ? [B] : [], !named); assert.ok(session.conflicts.has(board(session).id));
  await f.write({[B]: redrawn(f.files, track("later", 4))}); await session.synchronize([B]);
  await session.resolveConflict(board(session).id, "keep"); await saved(session); assert.deepEqual(tracks(f.files), ["first", "later", "one", "theirs"]);
});
checks["left-alone file only re-read with changed files"] = withOpen(async f => {
  const {session} = f, reads = []; for (let n = 0; n < 12; n++) add(session, shDoc("more" + n, "More " + n));
  await extra(session); await f.write({[B]: redrawn(f.files, track("theirs", 3))});
  deadly = boardRead; await assert.rejects(session.synchronize([B]), /could not be read/); await settled(session);
  const {folderRead} = f.host; f.host.folderRead = q => { reads.push(...q.paths); return folderRead(q); };
  const before = started; await f.write({[S]: wired(f.files, wire("theirs", 3))}); await session.synchronize([S]); await settled(session);
  assert.ok(sheet(session).items.some(i => i.id === "theirs") && started === before); assert.deepEqual([...new Set(reads)].sort(), [B, MANIFEST, S]);
});
for (const [when, skip] of [["at once", 0], ["halfway", 1]]) checks["worker lost restoring folder " + when] = withOpen(async f => {
  const {session} = f; await extra(session); await f.write({[B]: redrawn(f.files, track("theirs", 3)), [S]: wired(f.files, wire("theirs", 3))});
  lose("owner"); lose("restore", "asked", {skip});
  const pat = new RegExp("^Error: (Schematic, Board layout|Board layout, Schematic) changed on disk, or could not be read\\. " +
    "This window still shows the earlier version\\. .*reopen the project to read them again\\. The project worker stopped \\(Out of memory\\)\\.$");
  await assert.rejects(session.synchronize([B]), pat); assert.ok(!losses.length); await session.synchronize([B]); await settled(session);
  for (const doc of [board(session), sheet(session)]) assert.ok(doc.items.some(i => i.id === "theirs"));
  lose("designFiles"); lose("restore"); await assert.rejects(session.designFiles(), /^Error: The project worker stopped \(Out of memory\)\.$/);
});
checks["save without worker names missing and changed files"] = withOpen(async f => {
  const {session, host} = f, {folderRead} = host; await extra(session); draw(session, track("one", 1)); await f.write({[B]: redrawn(f.files, track("theirs", 3))});
  host.folderRead = q => { if (q.paths.includes(E)) throw Error("Extra.wsch does not exist"); return folderRead(q); }; lose("plan"); lose("restore");
  const pat = /^Error: The project was not saved\. (Board layout, Extra|Extra, Board layout) changed on disk, or could not be read\. .*reopen the project to read them again\./;
  await assert.rejects(session.save({all: true}), pat); assert.ok(session.dirty); host.folderRead = folderRead;
});
checks["many out-of-date files name three"] = withOpen(async f => {
  for (let n = 0; n < 12; n++) add(f.session, shDoc("more" + n, "More " + n)); await saved(f.session);
  await f.write(Object.fromEntries([...f.files].filter(([p]) => /^More /.test(p)).map(([p, b]) => [p, Buffer.from(text(b) + "\n")]))); lose("designFiles"); lose("restore");
  await assert.rejects(f.session.designFiles(), /^Error: More \d+, More \d+, More \d+ and 9 more changed on disk, or could not be read\./);
});
checks["each outside change re-reads once on worker loss"] = withOpen(async f => {
  for (const n of [1, 2]) {
    await f.session.synchronize([], true); await f.write({[B]: redrawn(f.files, track("theirs" + n, 3)), [S]: wired(f.files, wire("theirs" + n, 3))});
    lose("owner"); await f.session.synchronize([B]); await settled(f.session); assert.ok(!losses.length);
    for (const doc of [board(f.session), sheet(f.session)]) assert.ok(doc.items.some(i => i.id === "theirs" + n));
  }
});
checks["settings conflict resolution ignores left-alone file"] = withOpen(async (f, start) => {
  const {session} = f, {project} = session; project.name = "Mine"; H.recordSettings(session); await f.write({[B]: redrawn(f.files, track("theirs", 3))}); deadly = boardRead;
  await assert.rejects(session.synchronize([], true), /could not be read/); await f.write({[MANIFEST]: Buffer.from(text(start.get(MANIFEST)).replace('"Loss"', '"Theirs"'))});
  await session.synchronize([MANIFEST]); assert.ok(session.conflicts.has(project.id)); const before = started; await session.resolveConflict(project.id, "keep"); await settled(session);
  assert.deepEqual([started, project.name, session.conflicts.has(project.id)], [before, "Mine", false]);
});
const ENGINE = fs.readFileSync(require("../support/app-source-paths.cjs").appFile("folder-project-engine.js"), "utf8");
const fatal = Object.fromEntries([...new Set([...ENGINE.slice(ENGINE.indexOf("async function run(")).matchAll(/^ +case "(\w+)":/gm)].map(m => m[1]))].map(op => [op, m => m.op === op]));
for (const [name, kind] of [["a library file", "library"], ["the board", "pcb"], ["a sheet", "schematic"]])
  fatal["reading " + name] = m => m.op === "owner" && m.ref.kind === kind || m.op === "owners" && m.refs.some(r => r.kind === kind);
let outside;
const changes = start => outside ??= (async () => {
  const first = await open(start); await extra(first.session); await first.session.close(); const from = first.files, writer = await open(from), {session} = writer;
  session.project.library.push(structuredClone(DEF_R)); session.record([{id: "def-r", kind: "library", name: "R", owner: DEF_R}]);
  draw(session, PART_R); draw(session, wire("theirs", 3), sheet(session)); await saved(session); await session.close();
  const changed = Object.fromEntries([...writer.files].filter(([p, b]) => !from.has(p) || text(from.get(p)) !== text(b)));
  assert.equal(Object.keys(changed).length, 4); return {from, changed};
})();
const watching = new Set(), met = new Set();
for (const follow of [false, true]) for (const [name, kills] of Object.entries(fatal))
  checks["worker dies on " + name + (follow ? " (follow)" : "")] = async start => {
    const {from, changed} = await changes(start); const f = await withGlobals({addEventListener: (ev, l) => { if (ev === "folderChanged") watching.add(l); }}, () => open(from));
    const {session} = f, messages = told(session), doc = docBy(session, "extra"); let killed = 0;
    const step = async (what, work, most = 2) => {
      const [w, k] = [started, killed]; messages.length = 0; const result = await work().then(value => ({value}), error => ({error}));
      for (let at = -1; at !== started;) { at = started; await H.tick(10); await settled(session); } if (result.error) messages.push(result.error.message);
      assert.ok(started - w <= 6 && messages.length <= most, what + ": " + (started - w) + " workers, said: " + messages.join(" // ")); return {...result, killed: killed - k};
    };
    try {
      if (follow) { session.project.revision = {id: "rev-a", letter: "A", status: "draft"}; H.recordSettings(session); draw(session, track("mine", 8)); }
      await f.write(changed); deadly = m => kills(m) && killed < 60 && (killed++, met.add(name), true);
      await step("the change", async () => { for (const w of watching) w({detail: {grant: session.grant, seq: 1, paths: Object.keys(changed)}}); await H.tick(); },
        name === "designFiles" && follow ? 2 : 1);
      await step("a revision", () => session.designFiles()); await step("a draft", () => session.flushDrafts({required: true})); draw(session, wire("wire", 1), doc); let done;
      for (let tries = 3; tries-- && !done?.value?.saved;) done = await step("a save", () => session.save(follow ? {all: true} : {documentId: "extra", only: ["extra"]}));
      if (!done.killed) assert.ok(done.value?.saved || follow && /could not be read|Save a copy|Resolve the/.test(done.error?.message));
      await step("Save As", () => session.copyTo("Copy.waffle"));
    } finally { deadly = null; watching.clear(); await session.close(); }
  };
checks["unreadable manifest tried once"] = withOpen(async (f, start) => {
  const {session} = f, messages = told(session); await f.write({[MANIFEST]: Buffer.from(text(start.get(MANIFEST)).replace('"Loss"', '"Renamed"')), [S]: wired(f.files, wire("theirs", 3))});
  deadly = m => m.op === "manifest"; const before = started; await assert.rejects(session.synchronize([], true), /stopped twice/); lose("designFiles");
  for (let n = 0; n < 3; n++) { await session.designFiles().catch(() => {}); await H.tick(30); await settled(session); }
  assert.ok(!losses.length && started - before <= 4 && !messages.length); deadly = null; await session.synchronize([MANIFEST]); await settled(session);
  assert.ok(session.project.name === "Renamed" && sheet(session).items.some(i => i.id === "theirs"));
});
for (const which of [S, ""]) checks["Save As after readable " + (which || "folder")] = withOpen(async f => {
  const {session} = f, {folderRead} = f.host; let denied = false;
  f.host.folderRead = q => { if (denied && (!which || q.paths.includes(which))) throw Error("The file is in use"); return folderRead(q); };
  draw(session, track("one", 1)); lose("designFiles", "asked", {then: () => { denied = true; }}); await session.designFiles().catch(() => {}); await settled(session); denied = false;
  draw(session, wire("wire", 1), sheet(session)); assert.ok((await session.copyTo("Copy.waffle")).plan.length && !session.conflicts.size); await saved(session);
});
checks["only request losing worker twice fails"] = withOpen(async f => {
  draw(f.session, track("one", 1)); lose("designFiles"); lose("designFiles"); const [snap, owners] = await Promise.allSettled([f.session.designFiles(), f.session.savedOwners()]);
  assert.match(snap.reason?.message || "", /stopped twice/); assert.equal(owners.status, "fulfilled");
});
checks["deleted doc changed outside omitted from revision & draft"] = withOpen(async f => {
  const {session} = f, gone = sheet(session); session.project.documents = session.project.documents.filter(d => d !== gone);
  session.record([{id: gone.id, kind: gone.kind, deleted: true}]); lose("designFiles", "asked", {then: () => f.write({[S]: wired(f.files, wire("theirs", 3))})});
  assert.ok(!(await session.designFiles()).files.some(x => x.path === S)); await session.flushDrafts({required: true}); await settled(session);
});
checks["window closes during restart"] = async start => {
  for (const op of ["restore", "plan"]) {
    const f = await open(start), {session} = f, {folderRead} = f.host; draw(session, track("one", 1));
    let entered, go; const reading = new Promise(r => { entered = r; }), gate = new Promise(r => { go = r; });
    lose("designFiles", "asked", {then: () => { f.host.folderRead = async q => { entered(); await gate; return folderRead(q); }; }});
    const asked = session.designFiles().then(() => "done", e => e.name); await reading; if (op === "plan") f.host.folderRead = folderRead;
    const closing = session.close(); go(); await closing; assert.equal(await asked, "AbortError"); await settled({}); assert.equal(live, 0);
  }
};
checks["unreadable folder during restart fails and retries"] = withOpen(async f => {
  const {session} = f, {folderReadLease} = f.host; draw(session, track("one", 1));
  lose("designFiles", "asked", {then: () => { f.host.folderReadLease = () => { throw Error("The folder is not available."); }; }});
  await assert.rejects(session.designFiles(), /folder is not available/); assert.ok(session.dirty && !session.readOnly);
  f.host.folderReadLease = folderReadLease; await saved(session); assert.deepEqual(tracks(f.files), ["first", "one"]);
});
require("../support/async-suite.cjs")(async () => {
  const {warn} = console, unhandled = []; console.warn = (...a) => { if (!/^A background worker was lost \(project worker\)/.test(a[0])) warn(...a); };
  process.on("unhandledRejection", e => unhandled.push(e));
  try {
    const project = Waffle.project("Loss"), layout = boardOf(project); layout.items.push(track("first", 0)); const start = H.projectFiles(project, {entryDocument: layout.id}).files;
    const only = process.argv[2], names = Object.keys(checks).filter(n => !only || n.includes(only)), failed = [];
    for (const name of names) {
      losses.length = 0; let timer;
      try {
        await Promise.race([checks[name](start), new Promise((_, rej) => { timer = setTimeout(() => rej(Error("it did not finish")), 20000); })]);
        assert.deepEqual(unhandled.splice(0).map(e => e.message), []);
      } catch (e) { failed.push(name); console.log("FAIL " + name + ": " + (process.env.DEBUG ? e.stack : e.message.split("\n")[0])); }
      clearTimeout(timer);
    }
    assert.deepEqual(failed, []); console.log("folder-worker-loss: ok (" + names.length + " checks, " + started + " workers)");
  } finally { console.warn = warn; WaffleWorkerPool.script = script; await closeWorkers(); }
}, {exit: true});
