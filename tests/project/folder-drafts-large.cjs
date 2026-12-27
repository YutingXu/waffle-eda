"use strict";
// The private draft of a large file is its saved bytes, kept once, and the edits since: later drafts stay small however
// large the board is. Such a draft restores the same document as the window had, also as a separate copy once the folder
// has changed, keeps a new base after a save, and says so when it is damaged. A file with Windows line endings is kept
// the same way, and a large definition that is only used needs no copy but its saved file. Real folder session and project worker, in-memory folder and shelf.
// Run: node tests/project/folder-drafts-large.cjs
const assert = require("node:assert/strict");
require("../support/native-cad.cjs");
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of ["i18n", "zip", "sexpr", "zipjs-deflate", "format-2-models", "format-2-closure", "import-sidecars", "project-archive", "browser-project", "worker-pool", "folder-project-engine", "folder-project"])
  require(appFile(name + ".js"));
const {shelf} = require("./folder-drafts.cjs");
const closeWorkers = require("../support/folder-worker.cjs")();

async function run(newline) {
  const design = Waffle.project("Large"), pcb = design.documents.find(d => d.kind === "pcb");
  for (let i = 0; i < 12000; i++) pcb.items.push({id: "t" + i, kind: "track", points: [[i % 50, i / 300], [i % 50 + .5, i / 300]], width: .2, layer: "Top", net: "N" + i % 9});
  // (A definition of over 64 KB, on the board.)
  design.library.push({id: "big", name: "Big", prefix: "U", symbol: {width: 10, height: 10, pins: [], shapes: Array.from({length: 2000}, (_, i) => ({kind: "line", points: [[i % 90, 0], [i % 90, 5]]}))}});
  pcb.items.push({id: "u1", kind: "part", def: "big", ref: "U1", at: [5, 5], rot: 0, layer: "Top"});
  const {files: members, manifestPath} = WaffleFormat2Model.fromEditor(design, {}), files = new Map(members.map(row => [row.path, Buffer.from(Buffer.from(WaffleFormat2.serialize(row.file)).toString().replaceAll("\n", newline))]));
  const boardPath = [...files.keys()].find(path => path.endsWith(".wpcb")), store = shelf(), written = [];
  const {write} = store;
  store.write = (...args) => { written.push({head: args[3], rows: args[4] || [], assets: args[5] || []}); return write(...args); };
  const sessions = [];
  const window_ = async disk => {
    const folder = Object.assign(WaffleBrowserProject.create(manifestPath, disk, {temporary: false}), {draftScope: "large"}), restored = [];
    const session = await WaffleFolderProject.open(folder, {host: folder.host, draftStore: store, restoreDraft(value) { restored.push(structuredClone({...value, session: undefined})); return value.separate ? null : true; }});
    await session.ensureDocument(pcb.id, {purpose: "test"});
    sessions.push(session);
    return {session, restored, folder, board: () => session.project.documents.find(d => d.id === pcb.id),
      edit(id, x) {
        const board = this.board(), item = {...board.items.find(i => i.id === "t0"), id, points: [[x, 1], [x, 2]]}, gone = "t" + (100 + x);
        board.items = [...board.items.filter(i => i.id !== gone), item];
        session.record([{id: pcb.id, kind: "pcb", put: [structuredClone(item)], remove: [gone]}]);
      }};
  };
  const items = owner => owner.items.map(i => JSON.stringify(i)).sort();
  try {
    const one = await window_(files);
    one.edit("a", 1);
    await one.session.flushDrafts({required: true});
    const first = written.at(-1), base = first.assets[1];
    const [board, used] = [pcb.id, "big"].map(id => first.rows.find(r => r.id === id)), parts = first.assets.filter(a => board.originals.includes(a.key));
    assert.ok(parts.length > 1 && first.assets.every(a => a.key.startsWith("base/") && a.bytes.length <= 1 << 20));
    assert.deepEqual([used.used, used.edits, used.owner], [true, [], undefined], "a definition only used is its saved file");
    assert.ok(Buffer.concat(parts.map(a => a.bytes)).equals(Buffer.from(files.get(boardPath))), "the first draft keeps the saved file, in parts");
    assert.equal(first.head.version, 2, "an older Waffle is told that the draft needs a newer one");
    one.edit("b", 2);
    await one.session.flushDrafts({required: true});
    const second = written.at(-1);
    assert.equal(second.assets.length, 0, "the saved file is kept once");
    assert.ok(JSON.stringify([second.head, second.rows]).length < 5000, "the next draft is the edits alone");
    const count = written.length;
    await one.session.flushDrafts({required: true});
    assert.equal(written.length, count, "nothing changed: no draft is written");

    // Another window after a crash, with the folder as it was.
    const two = await window_(files), [offer] = await two.session.listDrafts();
    assert.equal(offer.state, "matches");
    await two.session.resolveDraft(offer, "restore");
    const row = two.restored[0].bundle.rows.find(r => r.id === pcb.id);
    assert.deepEqual(items(row.owner), items(one.board()), "the draft restores the document as the window had it");
    assert.deepEqual(two.restored[0].bundle.originals, [], "the saved file does not travel as an attachment");

    // The folder has changed since: only a separate copy, from the draft's own saved file.
    const disk = new Map(files);
    const lines = Buffer.from(files.get(boardPath)).toString().split(newline);
    lines.splice(lines.findIndex(line => line.includes('"kind":"track"')), 1);
    disk.set(boardPath, new TextEncoder().encode(lines.join(newline)));
    const three = await window_(disk), [changed] = await three.session.listDrafts();
    assert.equal(changed.state, "changed");
    await three.session.resolveDraft(changed, "separate");
    assert.deepEqual(items(three.restored[0].bundle.rows.find(r => r.id === pcb.id).owner), items(one.board()), "a separate copy needs nothing of the changed folder");

    // Damaged: refused, and kept.
    const [stored] = store.data.values(), bytes = stored.originals.get(base.key);
    stored.originals.set(base.key, {...bytes, bytes: bytes.bytes.slice(0, -1)});
    await assert.rejects(two.session.resolveDraft(offer, "restore"), /private draft of .* is damaged/);
    stored.originals.set(base.key, bytes);
    assert.equal(store.data.size, 1);

    // A save covers the draft; the next one stands on the file as saved.
    await one.session.save({all: true});
    await one.session.flushDrafts();
    assert.equal(store.data.size, 0, "a save retires the draft and its base");
    one.edit("c", 3);
    await one.session.flushDrafts({required: true});
    const [after] = store.data.values(), keys = [...after.originals.keys()];
    assert.equal(keys.length, first.assets.length);
    assert.notEqual(keys[1], base.key, "the next draft keeps the file as it was saved");
  } finally {
    for (const session of sessions) await session.close();
  }
}
require("../support/async-suite.cjs")(async () => {
  try { for (const newline of ["\n", "\r\n"]) await run(newline); }
  finally { await closeWorkers(); }
  console.log("folder-drafts-large: ok");
});
