"use strict";
// Large-file private drafts: saved bytes kept once in parts, incremental edits stay small, LF & CRLF.
const assert = require("node:assert/strict"); require("../support/native-cad.cjs"); const H = require("../support/project-test.cjs");
H.loadApp("i18n", "zip", "zipjs-deflate", "format-2-models", "worker-pool", "@folder"); const closeWorkers = require("../support/folder-worker.cjs")();
async function run(newline) {
  const design = Waffle.project("Large"), pcb = H.boardOf(design);
  for (let i = 0; i < 12000; i++) pcb.items.push({id: "t" + i, kind: "track", points: [[i % 50, i / 300], [i % 50 + .5, i / 300]], width: .2, layer: "Top", net: "N" + i % 9});
  design.library.push({id: "big", name: "Big", prefix: "U",
    symbol: {width: 10, height: 10, pins: [], shapes: Array.from({length: 2000}, (_, i) => ({kind: "line", points: [[i % 90, 0], [i % 90, 5]]}))}});
  pcb.items.push({id: "u1", kind: "part", def: "big", ref: "U1", at: [5, 5], rot: 0, layer: "Top"}); const {files: members, manifestPath} = WaffleFormat2Model.fromEditor(design, {});
  const files = new Map(members.map(r => [r.path, Buffer.from(Buffer.from(WaffleFormat2.serialize(r.file)).toString().replaceAll("\n", newline))]));
  const boardPath = [...files.keys()].find(p => p.endsWith(".wpcb")), store = H.shelf(), written = [], {write} = store, sessions = [];
  store.write = (...args) => (written.push({head: args[3], rows: args[4] || [], assets: args[5] || []}), write(...args));
  const window_ = async disk => {
    const folder = Object.assign(WaffleBrowserProject.create(manifestPath, disk, {temporary: false}), {draftScope: "large"}), restored = [];
    const session = await WaffleFolderProject.open(folder, {host: folder.host, draftStore: store,
      restoreDraft(v) { restored.push(structuredClone({...v, session: undefined})); return v.separate ? null : true; }});
    await session.ensureDocument(pcb.id, {purpose: "test"}); sessions.push(session);
    return {session, restored, board: () => session.project.documents.find(d => d.id === pcb.id), edit(id, x) {
        const b = this.board(), item = {...b.items.find(i => i.id === "t0"), id, points: [[x, 1], [x, 2]]}, gone = "t" + (100 + x);
        b.items = [...b.items.filter(i => i.id !== gone), item]; session.record([{id: pcb.id, kind: "pcb", put: [structuredClone(item)], remove: [gone]}]);
      }};
  };
  const items = o => o.items.map(i => JSON.stringify(i)).sort();
  try {
    const one = await window_(files); one.edit("a", 1); await one.session.flushDrafts({required: true});
    const first = written.at(-1), base = first.assets[1], [board, used] = [pcb.id, "big"].map(id => first.rows.find(r => r.id === id));
    const parts = first.assets.filter(a => board.originals.includes(a.key)); assert.ok(parts.length > 1 && first.assets.every(a => a.key.startsWith("base/") && a.bytes.length <= 1 << 20));
    assert.deepEqual([used.used, used.edits, used.owner, first.head.version], [true, [], undefined, 2]);
    assert.ok(Buffer.concat(parts.map(a => a.bytes)).equals(Buffer.from(files.get(boardPath)))); one.edit("b", 2); await one.session.flushDrafts({required: true});
    const second = written.at(-1); assert.ok(second.assets.length === 0 && JSON.stringify([second.head, second.rows]).length < 5000);
    const count = written.length; await one.session.flushDrafts({required: true}); assert.equal(written.length, count);
    const two = await window_(files), [offer] = await two.session.listDrafts(); assert.equal(offer.state, "matches"); await two.session.resolveDraft(offer, "restore");
    assert.deepEqual([items(two.restored[0].bundle.rows.find(r => r.id === pcb.id).owner), two.restored[0].bundle.originals], [items(one.board()), []]);
    const disk = new Map(files), lines = Buffer.from(files.get(boardPath)).toString().split(newline);
    lines.splice(lines.findIndex(l => l.includes('"kind":"track"')), 1); disk.set(boardPath, H.encode(lines.join(newline)));
    const three = await window_(disk), [changed] = await three.session.listDrafts(); assert.equal(changed.state, "changed"); await three.session.resolveDraft(changed, "separate");
    assert.deepEqual(items(three.restored[0].bundle.rows.find(r => r.id === pcb.id).owner), items(one.board()));
    const [stored] = store.data.values(), bytes = stored.originals.get(base.key); stored.originals.set(base.key, {...bytes, bytes: bytes.bytes.slice(0, -1)});
    await assert.rejects(two.session.resolveDraft(offer, "restore"), /private draft of .* is damaged/); stored.originals.set(base.key, bytes); assert.equal(store.data.size, 1);
    await one.session.save({all: true}); await one.session.flushDrafts(); assert.equal(store.data.size, 0); one.edit("c", 3); await one.session.flushDrafts({required: true});
    const [after] = store.data.values(), keys = [...after.originals.keys()]; assert.ok(keys.length === first.assets.length && keys[1] !== base.key);
  } finally { for (const s of sessions) await s.close(); }
}
require("../support/async-suite.cjs")(async () => { try { for (const nl of ["\n", "\r\n"]) await run(nl); } finally { await closeWorkers(); } console.log("folder-drafts-large: ok"); });
