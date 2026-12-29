"use strict";
const {assert, deq, ok, loadFormat2, utf8, fileText, physText, makeRec} = require("../support/format2-test.cjs");
const gc = (() => { try { require("v8").setFlagsFromString("--expose-gc"); return require("vm").runInNewContext("gc"); } catch { return null; } })();
const {F, M, E} = loadFormat2("folder-project-engine");

function sameAnswers() {
  const opts = {knownKinds: ["track", "netlabel"], nativeField: () => undefined};
  const lf = '{"kind":"pcb","formatVersion":"2.0","id":"board"}\n{"kind":"track","id":"a","order":"K","points":[[1,2],[3,4]]}\n'
    + '{"kind":"track","id":"b","net":"\u00b5\u03a9 \\"quoted\\""}\n{"kind":"netlabel","id":"c","extra": { "z" : 1.20e2, "list": [1,  2] },"text":"SENSE"}\n'
    + '{"id":"d","kind":"futureRank","payload" : 1.0}\n{"kind":"track","id":"e","order":"V"}\n';
  for (const src of [lf, lf.replaceAll("\n", "\r\n")]) {
    const kept = F.parse(utf8(src), opts), file = F.parse(utf8(src), opts); F.release(file);
    deq([physText(file), fileText(file), [...F.lines(file)], [...F.lines(file, true)], [...file.records()], [...file.projectedRecords()],
      file.size, file.byteLength, file.tailOrder, file.transport],
    [src, lf, [...F.lines(kept)], [...F.lines(kept, true)], [...kept.records()], [...kept.projectedRecords()], kept.size, kept.byteLength, kept.tailOrder, kept.transport]);
    for (const {id} of kept.records())
      deq([file.get(id), file.rawRecord(id), F.rowTokens(file, id), file.countRange("", id)], [kept.get(id), kept.rawRecord(id), F.rowTokens(kept, id), kept.countRange("", id)]);
    assert.notEqual(file.get("a"), file.get("a")); assert.throws(() => file.get("a").points.push([5, 6]), TypeError);
    const edits = b => ({put: [{...b.get("c"), text: "NEW"}, {...b.get("a"), order: "M"}, {kind: "track", id: "f"}], remove: ["b"]});
    const from = F.applyDelta(file, edits(file)), wanted = F.applyDelta(kept, edits(kept));
    deq([physText(from.file), from.splices, from.file.tailOrder], [physText(wanted.file), wanted.splices, wanted.file.tailOrder]);
    ok(physText(from.file).includes('"extra": { "z" : 1.20e2, "list": [1,  2] },"text":"NEW"'));
  }
  const file = F.parse(lf, opts); F.release(file); deq([...file.records(new Set(["netlabel"]))].map(r => r.id), ["c"]);
}
async function keptBytes() {
  const design = Waffle.project("Kept"), board = {...Waffle.sheet("pcb", "Board"), id: "board"};
  board.items = Array.from({length: 40000}, (_, i) => ({kind: "track", id: "track-" + i, layer: "Top", net: i ? "N" + i % 50 : "\u03a9",
    width: 0.15, points: [[i / 100, 1], [i / 100, 2], [i / 100 + 1, 3]]}));
  design.documents = [board]; const {manifest, manifestPath, files} = M.fromEditor(design), {path, file} = files.find(r => r.file.header.kind === "pcb");
  const bytes = utf8(fileText(file) + '{"kind":"futureRow", "id":"zz","rank" : 1.0}\n'), engine = E.create();
  const root = await engine.run({op: "manifest", record: makeRec(manifestPath, manifest)}), ref = root.members.find(r => r.id === "board");
  const used = () => { gc(); gc(); const m = process.memoryUsage(); return m.heapUsed + m.external; }, before = used();
  await engine.run({op: "owner", record: makeRec(path, bytes), ref}); await new Promise(r => setImmediate(r));
  const opened = (used() - before) / bytes.length, put = board.items.map(i => ({...i, width: 0.2}));
  let planned = await engine.run({op: "plan", changes: [{id: "board", kind: "pcb", put, remove: []}], attachments: []});
  put.length = 0; const [entry] = planned.plan; await engine.run({op: "accepted", token: planned.token, hashes: {[entry.path]: "0".repeat(64)}});
  planned = null; entry.splice = null; const saved = (used() - before) / bytes.length;
  console.log("kept bytes per byte of file: opened " + opened.toFixed(2) + ", after every row was saved " + saved.toFixed(2));
  ok(opened < 3.3 && saved < 3.3, "opened=" + opened + " saved=" + saved);
}
require("../support/async-suite.cjs")(async () => { sameAnswers(); if (gc) await keptBytes(); });
