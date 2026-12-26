"use strict";
// Private drafts under random use, against a plain model of who holds what. Windows of one folder add objects to a large
// board, a sheet and the project's notes, keep drafts, crash, restore each other's drafts, undo that, save, meet each
// other's saves on disk, answer with one version or the other, and discard changes. After each step a window that opens
// the project is offered every draft whose work is not on disk, unless a later draft on offer has all of it, and a
// restored draft brings back exactly its work. Nobody but its own window or the user removes a draft with other work.
// Run: node tests/project/folder-drafts-random.cjs [first seed, seeds, steps]; without them, seeds that once found a fault.
const assert = require("node:assert/strict");
globalThis.WaffleAutosave = {constants: {DEBOUNCE: 1e9, MAX_WAIT: 1e9}}; // drafts are kept when the test says so
require("../support/native-cad.cjs");
const {appFile} = require("../support/app-source-paths.cjs");
for (const name of ["i18n", "zip", "sexpr", "zipjs-deflate", "format-2-models", "format-2-closure", "import-sidecars", "project-archive", "browser-project",
  "worker-pool", "folder-project-engine", "format-2-upgrades", "revision-store", "folder-project", "project-session", "leave-project", "folder-project-ui"]) require(appFile(name + ".js"));
const {shelf, captureRestore} = require("./folder-drafts.cjs");
const clone = value => JSON.parse(JSON.stringify(value));

async function run(seed, steps) {
  let state = seed * 2654435761 >>> 0 || 1;
  const random = n => { state ^= state << 13; state ^= state >>> 17; state ^= state << 5; return (state >>> 0) % n; };
  const design = Waffle.project("Random"), board = design.documents.find(d => d.kind === "pcb"), sheet = design.documents.find(d => d.kind === "schematic");
  for (let i = 0; i < 700; i++) board.items.push({id: "t" + i, kind: "track", points: [[i % 97, i / 97], [i % 97 + .5, i / 97]], width: .2, layer: "Top", net: "N" + i % 9});
  sheet.items.push({id: "w0", kind: "wire", points: [[0, 0], [2, 0]]});
  const {files, manifestPath} = WaffleFormat2Model.fromEditor(design, {});
  const folder = Object.assign(WaffleBrowserProject.create(manifestPath, new Map(files.map(f => [f.path, WaffleFormat2.serialize(f.file)])), {temporary: false}), {draftScope: "random"});
  const host = {...folder.host, folderClose() {}}; // (one grant for every window)
  const store = shelf(), {write} = store, drafts = new Map(), saved = new Set(), windows = [], sessions = [], log = [];
  let count = 0, userDiscards = false, over = false;
  // The work in a project: the objects added, and the notes.
  const work = p => new Set([...p.documents.flatMap(d => d.items).map(i => i.id).filter(id => id.startsWith("n")), ...(p.notes ? [p.notes] : [])]);
  const unsaved = has => [...has].filter(id => !saved.has(id));

  const open = async () => {
    const w = {undo: null};
    const change = (fn, records) => {
      const p = w.session.project, before = new Map(p.documents.map(d => [d.id, new Map(d.items.map(i => [i.id, JSON.stringify(i)]))])), notes = p.notes;
      fn();
      const out = p.documents.map(d => {
        const old = before.get(d.id), here = new Set(d.items.map(i => i.id));
        return {id: d.id, kind: d.kind, put: d.items.filter(i => old.get(i.id) !== JSON.stringify(i)).map(clone), remove: [...old.keys()].filter(id => !here.has(id))};
      }).filter(c => c.put.length || c.remove.length);
      const {documents, library, blobs, ...settings} = p;
      if (p.notes !== notes) out.push({id: p.id, kind: "project", settings: clone(settings)});
      for (const seen of w.session.restoredDrafts || []) seen(records || [{}], 1);
      if (out.length) w.session.record(out, {atomic: true});
      return true;
    };
    w.change = change;
    const restoreDraft = await captureRestore({project: () => w.session.project, info() {}, markUnsaved() {}, touchedAll: null, replaceProject: async p => { w.copy = p; return true; },
      edit(fn) {
        const before = clone({documents: w.session.project.documents, notes: w.session.project.notes ?? null}), record = {};
        w.undo = () => {
          const p = w.session.project;
          change(() => { for (const d of p.documents) d.items = before.documents.find(b => b.id === d.id).items; if (before.notes) p.notes = before.notes; else delete p.notes; });
          for (const seen of w.session.restoredDrafts) seen([record], -1);
        };
        return change(fn, [record]);
      }}, () => w.session);
    w.session = await WaffleFolderProject.open(folder, {host, restoreDraft, draftStore: {...store, async write(scope, writer, prior, head, rows, assets) {
      if (over) return;
      const old = drafts.get(writer);
      await write(scope, writer, prior, head, structuredClone(rows), structuredClone(assets));
      if (head) { w.writer = writer; drafts.set(writer, {window: w, has: new Set(unsaved(work(w.session.project)))}); return; }
      drafts.delete(writer);
      if (old && old.window !== w && !userDiscards) assert.deepEqual(unsaved(old.has), [], "a draft with work that was never saved was removed");
    }}, workerFactory: () => { const engine = WaffleFolderProjectEngine.create(); return {run: async (op, message, read, readBatch) => structuredClone(await engine.run({op, ...message, read, readBatch})), close() {}}; }});
    sessions.push(w.session);
    for (const d of w.session.documents()) await w.session.ensureDocument(d.id, {purpose: "test"});
    return w;
  };
  const flush = w => w.session.flushDrafts({required: true});
  const synchronize = async but => { for (const w of windows) if (w !== but) await w.session.synchronize([], true); };
  const add = (w, kind) => w.change(() => {
    const p = w.session.project, id = "n" + ++count;
    w.undo = null;
    if (kind === "notes") { if (p.notes) saved.add(p.notes); p.notes = id; } // (The notes that were there are given up for these.)
    else p.documents.find(d => d.kind === kind).items.push({...clone((kind === "pcb" ? board : sheet).items[0]), id});
  });
  const has = w => work(w.session.project);
  const steps_ = {
    board: w => add(w, "pcb"), sheet: w => add(w, "schematic"), notes: w => add(w, "notes"),
    draft: flush,
    crash: async w => { await flush(w); windows.splice(windows.indexOf(w), 1); },
    async restore(w) {
      const offers = await w.session.listDrafts(), offer = offers.find(o => o.state === "matches" && !windows.includes(drafts.get(o.head.writer).window));
      if (!offer) return;
      const {has: wanted} = drafts.get(offer.head.writer);
      await w.session.resolveDraft(offer, "restore");
      for (const id of wanted) assert.ok(has(w).has(id) || saved.has(id), "the restored draft lacks " + id);
    },
    undo: w => w.undo?.(w.undo = null),
    async save(w) {
      const wanted = [...has(w)];
      if (w.session.conflicts.size || (await w.session.save({all: true}).catch(() => ({saved: false}))).saved === false) return;
      for (const id of wanted) saved.add(id);
      await w.session.flushDrafts();
      await synchronize(w);
    },
    // The other window saves a change to the same thing.
    async meet(w) {
      const other = windows.find(o => o !== w);
      add(other, ["pcb", "schematic", "notes"][random(3)]);
      await steps_.save(other);
      for (const id of [...w.session.conflicts.keys()]) await w.session.resolveConflict(id, random(4) ? "disk" : "keep").catch(() => {});
    },
    async revert(w) {
      const doc = w.session.project.documents[random(2)];
      await w.session.discardDocument(doc.id, owner => { doc.items = clone(owner.items); return true; }).catch(() => {});
    },
    async discard(w) {
      const [offer] = (await w.session.listDrafts()).filter(o => !windows.includes(drafts.get(o.head.writer).window));
      userDiscards = true;
      try { if (offer && !random(4)) await w.session.resolveDraft(offer, "discard"); } finally { userDiscards = false; }
    }
  };
  const names = Object.keys(steps_).flatMap(name => Array({notes: 2, draft: 3, restore: 5, meet: 5, crash: 3, undo: 2}[name] || 1).fill(name));
  try {
    for (let i = 0; i < steps; i++) {
      while (windows.length < 2) windows.push(await open());
      const at = random(windows.length), name = names[random(names.length)];
      log.push(name + " " + at);
      await steps_[name](windows[at]);
      const visitor = await open(), offered = (await visitor.session.listDrafts()).map(o => drafts.get(o.head.writer));
      for (const draft of drafts.values()) if (!offered.includes(draft))
        for (const id of unsaved(draft.has)) assert.ok(offered.some(o => o.has.has(id)), "a draft with " + id + " is not offered, and no other has it");
    }
  } catch (error) { error.message = "seed " + seed + ", " + log.join(", ") + ": " + error.message; throw error; }
  finally { over = true; for (const session of sessions) await session.close(); }
}
if (require.main === module) require("../support/async-suite.cjs")(async () => {
  const [first, seeds = 1, steps = 40] = process.argv.slice(2).map(Number);
  for (const seed of first ? Array.from({length: seeds}, (_, i) => first + i) : [1, 3, 40, 164]) await run(seed, steps);
  console.log("folder-drafts-random: ok");
});
