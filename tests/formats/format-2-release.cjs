"use strict";
// A saved file's rows after WaffleFormat2.release: they answer from their text exactly as they did from the parsed
// records, keep the bytes of rows written another way, and the folder worker keeps little more than that text.
const assert = require("node:assert/strict");
// Node alone can collect and weigh its heap; the JavaScriptCore run checks the answers.
const gc = (() => { try { require("v8").setFlagsFromString("--expose-gc"); return require("vm").runInNewContext("gc"); } catch { return null; } })();
for (const name of ["model", "source-file", "format-2-codec", "format-2-units", "format-2-values", "format-2-model", "folder-project-engine"])
  require(require("../support/app-source-paths.cjs").appFile(name + ".js"));

const F = WaffleFormat2, M = WaffleFormat2Model, E = WaffleFolderProjectEngine;
const utf8 = new TextEncoder(), decoder = new TextDecoder();
const text = file => decoder.decode(F.serializePhysical(file));

// The same answers, for LF and CRLF files, with text beyond ASCII, escapes and a row written with other spacing.
function sameAnswers() {
  const options = {knownKinds:["track","netlabel"], nativeField: () => undefined};
  const lf = '{"kind":"pcb","formatVersion":"2.0","id":"board"}\n' +
    '{"kind":"track","id":"a","order":"K","points":[[1,2],[3,4]]}\n' +
    '{"kind":"track","id":"b","net":"\u00b5\u03a9 \\"quoted\\""}\n' +
    '{"kind":"netlabel","id":"c","extra": { "z" : 1.20e2, "list": [1,  2] },"text":"SENSE"}\n' +
    '{"id":"d","kind":"futureRank","payload" : 1.0}\n' +
    '{"kind":"track","id":"e","order":"V"}\n';
  for (const source of [lf, lf.replaceAll("\n", "\r\n")]) {
    const kept = F.parse(utf8.encode(source), options), file = F.parse(utf8.encode(source), options);
    F.release(file);
    assert.equal(text(file), source);
    assert.equal(decoder.decode(F.serialize(file)), lf);
    assert.deepEqual([...F.lines(file)], [...F.lines(kept)]);
    assert.deepEqual([...F.lines(file, true)], [...F.lines(kept, true)]);
    assert.deepEqual([...file.records()], [...kept.records()]);
    assert.deepEqual([...file.projectedRecords()], [...kept.projectedRecords()]);
    assert.deepEqual([file.size, file.byteLength, file.tailOrder, file.transport], [kept.size, kept.byteLength, kept.tailOrder, kept.transport]);
    for (const {id} of kept.records()) {
      assert.deepEqual(file.get(id), kept.get(id));
      assert.equal(file.rawRecord(id), kept.rawRecord(id));
      assert.deepEqual(F.rowTokens(file, id), F.rowTokens(kept, id));
      assert.equal(file.countRange("", id), kept.countRange("", id));
    }
    // The record is gone, and the one parsed in its place is as unchangeable as it was.
    assert.notEqual(file.get("a"), file.get("a"));
    assert.throws(() => file.get("a").points.push([5, 6]), TypeError);
    // An edit of a row with other spacing leaves the spacing of the values it did not change.
    const edits = before => ({put:[{...before.get("c"), text:"NEW"}, {...before.get("a"), order:"M"}, {kind:"track", id:"f"}], remove:["b"]});
    const from = F.applyDelta(file, edits(file)), wanted = F.applyDelta(kept, edits(kept));
    assert.equal(text(from.file), text(wanted.file));
    assert.ok(text(from.file).includes('"extra": { "z" : 1.20e2, "list": [1,  2] },"text":"NEW"'));
    assert.deepEqual(from.splices, wanted.splices);
    assert.equal(from.file.tailOrder, wanted.file.tailOrder);
  }
  const file = F.parse(lf, options);
  F.release(file);
  assert.deepEqual([...file.records(new Set(["netlabel"]))].map(row => row.id), ["c"]);

  // >= 1.2 MB incompressible record must compress/release/parse/edit cleanly without LZ4 buffer overflow.
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  let seed = 0x12345678;
  const payload = Array.from({length: 1250000}, () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return chars[(seed >>> 26) & 63];
  }).join("");
  const bigLine = '{"kind":"copperRegion","id":"big","order":"V","value":{"data":"' + payload + '"}}';
  const bigWire = '{"kind":"pcb","formatVersion":"2.0","id":"b1"}\n' + bigLine + "\n";
  const bigParsed = F.parse(utf8.encode(bigWire), {release: true});
  assert.equal(bigParsed.get("big").value.data, payload);
  assert.equal(decoder.decode(F.serialize(bigParsed)), bigWire);
  const bigCreated = F.parse(utf8.encode(bigWire));
  F.release(bigCreated);
  assert.equal(bigCreated.get("big").value.data, payload);

  // Fast copperRegion path in metadataEdits preserves top-level x-* and forward-compatible keys on changed pours.
  const pourDoc = {...Waffle.sheet("pcb", "PourBoard"), id: "pb1", items: [],
    pcbDrawing: {pours: [{layer: "Top", net: "GND", bounds: [0, 0, 10, 10], count: 1, data: "AAAA"}]}};
  const baseBoard = M.createDocument(pourDoc);
  const pourRow = [...baseBoard.records(new Set(["copperRegion"]))][0];
  const extended = F.applyDelta(baseBoard, {put: [{...pourRow, "x-vendor": {tag: 7}, futureField: "keep-me",
    value: {...pourRow.value, "x-nested": 42}}]}).file;
  F.release(extended);
  const changedPourDoc = {...pourDoc, pcbDrawing: {pours: [{layer: "Top", net: "GND", bounds: [0, 0, 20, 20], count: 1, data: "BBBB"}]}};
  const edits = M.documentEdits(extended, changedPourDoc, {settings: true});
  const updated = F.applyDelta(extended, edits).file;
  const savedPour = updated.get(pourRow.id);
  assert.equal(savedPour.value.data, "BBBB");
  assert.deepEqual(savedPour["x-vendor"], {tag: 7});
  assert.equal(savedPour.futureField, "keep-me");
  assert.equal(savedPour.value["x-nested"], 42);
}

// What the worker keeps for a board of many short tracks, one of them on a net with a character beyond Latin-1.
async function keptBytes() {
  const count = 40000, design = Waffle.project("Kept"), board = {...Waffle.sheet("pcb", "Board"), id:"board"};
  board.items = Array.from({length:count}, (_, i) => ({kind:"track", id:"track-" + i, layer:"Top", net:i ? "N" + i % 50 : "\u03a9",
    width:0.15, points:[[i / 100, 1], [i / 100, 2], [i / 100 + 1, 3]]}));
  design.documents = [board];
  const {manifest, manifestPath, files} = M.fromEditor(design), {path, file} = files.find(row => row.file.header.kind === "pcb");
  const record = (path, file) => { const bytes = F.serialize(file); return {path, bytes, sha256:F.sha256(bytes)}; };
  // The last row is one this version does not know, with spacing of its own.
  const bytes = utf8.encode(decoder.decode(F.serialize(file)) + '{"kind":"futureRow", "id":"zz","rank" : 1.0}\n');
  const engine = E.create(), root = await engine.run({op:"manifest", record:record(manifestPath, manifest)});
  const ref = root.members.find(row => row.id === "board"), length = bytes.length;
  const used = () => { gc(); gc(); const m = process.memoryUsage(); return m.heapUsed + m.external; };
  const before = used();
  await engine.run({op:"owner", record:{path, bytes, sha256:F.sha256(bytes)}, ref});
  await new Promise(resolve => setImmediate(resolve)); // the open's own result is let go
  const opened = (used() - before) / length, put = board.items.map(item => ({...item, width:0.2}));
  let planned = await engine.run({op:"plan", changes:[{id:"board", kind:"pcb", put, remove:[]}], attachments:[]});
  put.length = 0;
  const [entry] = planned.plan;
  await engine.run({op:"accepted", token:planned.token, hashes:{[entry.path]:"0".repeat(64)}});
  planned = null; entry.splice = null;
  const saved = (used() - before) / length;
  console.log("kept bytes per byte of file: opened " + opened.toFixed(2) + ", after every row was saved " + saved.toFixed(2));
  // Two for the text, which one character of it makes two bytes each if any row keeps the whole file, and one for a
  // row's fields. The parsed records are two more.
  assert.ok(opened < 3.3, "an opened file keeps its rows' text alone: " + opened);
  assert.ok(saved < 3.3, "a saved file keeps its rows' text alone: " + saved);
}

require("../support/async-suite.cjs")(async () => {
  sameAnswers();
  if (gc) await keptBytes();
});
