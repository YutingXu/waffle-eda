"use strict";
// The design rule worker leaves out of a reply the findings the editor still holds from the reply it names
// (request.have), and so keeps the numbers of that reply and of its last ones (drc-worker.js marked). The editor may
// name the same reply again and again, when edits overtake the ones after it. A list no longer kept is freed at
// once, and one that can still be named is not: a freed list reads as empty, and every finding would be sent again.
// Run: node tests/checks/drc-worker-replies.cjs
const assert = require("node:assert/strict"), {appFile} = require("../support/app-source-paths.cjs");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "nav-common", "spatial", "connectivity", "rules", "undo-store", "pcb-appearance", "stackup", "viastack", "board-shape", "pcb-pours",
  "polygon-pour", "stroke-font", "vectorize", "note-fields", "pcb-text-rich", "pcb-text", "pcb-draw", "kernel/geometry/mask-openings", "kernel/geometry/resolved-geometry-curves",
  "kernel/geometry/geometry-material", "kernel/geometry/resolved-geometry", "parts", "net-ties", "drc-certs", "drc-pours", "drc-findings", "checks", "drc", "drc-online", "drc-fixes", "drc-worker"])
  require(appFile(m + ".js"));

require("../support/async-suite.cjs")(async () => {
  const R = WaffleRules, project = Waffle.project("Replies"), doc = project.documents.find(d => d.kind === "pcb"), defs = new Map(), journal = WaffleDRCOnline.snapshots();
  doc.outline = [[-2, -2], [60, -2], [60, 20], [-2, 20]];
  for (let k = 0; k < 40; k++) doc.items.push({id: "t" + k, kind: "track", layer: "Top", net: "N" + k, width: .12, points: [[k, 0], [k, 5]]});
  const book = R.migrate(R.create()); book.list = book.list.filter(r => r.type === "clearance"); Object.assign(book.list[0], {gap: 1, id: "c"}); R.store(doc, project, book);
  // The numbers of each list freed: how many, and that its memory went.
  const free = Waffle.freeBuffer; let freed = [];
  Waffle.freeBuffer = buffer => { const n = buffer.byteLength / 8; free(buffer); freed.push(n); };
  const replies = new Map();
  // A check that names the reply `have`, after track `moved` was moved.
  const ask = async (have, moved, operation = "online") => {
    if (moved) { const k = doc.items.findIndex(i => i.id === moved); doc.items[k] = {...doc.items[k], points: doc.items[k].points.map(([x, y]) => [x + .05, y])}; }
    journal.record(doc, null, null, "0"); freed = [];
    const r = await WaffleDRCWorker.check(project, doc, defs, {operation, checkPours: true, preferences: {}, version: journal.documentVersions(doc), outer: "0", have: have && replies.get(have).mark}, {reader: journal});
    const list = r.violations || r.list, held = have ? replies.get(have).serials : [], name = "r" + (replies.size + 1);
    replies.set(name, {mark: r.mark, serials: [...r.serials, ...r.pourSerials || []]});
    assert.equal(r.partial, !!have && operation === "online");
    assert.ok(r.serials.length > 30, "the board has findings");
    assert.equal(list.length, r.partial ? r.serials.filter(n => !held.includes(n)).length : r.serials.length, name + ": every finding but the ones the editor holds");
    if (r.partial) assert.ok(list.length < r.serials.length, name + ": the ones held are left out");
    return freed;
  };
  const size = name => replies.get(name).serials.length;
  assert.deepEqual(await ask(null), []);
  assert.deepEqual(await ask("r1", "t5"), [], "r1 is named, r2 may be next");
  assert.deepEqual(await ask("r1", "t9"), [size("r2")], "r1 named again: r2 was dropped by the editor");
  assert.deepEqual(await ask("r1", "t12"), [size("r3")], "and again");
  assert.deepEqual(await ask("r4", "t15"), [size("r1")], "r4 taken: r1 is not named again");
  // A request that names no reply keeps the last ones, any of which the editor may still hold.
  assert.deepEqual(await ask(null, "t20", "manual"), []);
  assert.deepEqual(await ask("r5", "t22"), [size("r4"), size("r6")], "r5 is still there");
  assert.deepEqual(await ask("r5", "t25"), [size("r7")]);
  Waffle.freeBuffer = free;
  console.log("drc-worker-replies: a reply leaves out what the editor holds, however often it is named; lists that cannot be named are freed at once");
});
