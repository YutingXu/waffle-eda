"use strict";
// A saved file's rows after WaffleFormat2.releasedText let their records go, and after it packed their text into
// deflated blocks: they answer exactly as they did from the parsed records, keep the bytes of rows written another way,
// and the folder worker keeps little more than the blocks.
const assert = require("node:assert/strict");
// Node alone can collect and weigh its heap; the JavaScriptCore run checks the answers.
const gc = (() => { try { require("v8").setFlagsFromString("--expose-gc"); return require("vm").runInNewContext("gc"); } catch { return null; } })();
for (const name of ["zip", "sexpr", "zipjs-deflate", "format-2-models", "model", "source-file", "format-2-codec", "format-2-units", "format-2-values", "format-2-model", "folder-project-engine"])
  require(require("../support/app-source-paths.cjs").appFile(name + ".js"));

const F = WaffleFormat2, M = WaffleFormat2Model, E = WaffleFolderProjectEngine;
const utf8 = new TextEncoder(), decoder = new TextDecoder();
const text = file => decoder.decode(F.serializePhysical(file));

// The worker's own codecs, counting the blocks they inflate.
function released() {
  const count = {inflated:0, deflated:0};
  const store = F.releasedText({
    deflate(bytes) {
      count.deflated++;
      const writer = new WaffleZipDeflate({level:6}), first = writer.append(bytes), last = writer.flush();
      return Uint8Array.from([...first, ...last]);
    },
    inflate(bytes, length) { count.inflated++; return WaffleImportFormats.inflate(bytes, length, length, true); },
  });
  return {...store, count};
}
// Enough rows after a file's own for every one of its own to be packed.
const filler = F.parse('{"kind":"pcb","formatVersion":"2.0","id":"filler"}\n' + Array.from({length:400}, (_, i) =>
  '{"kind":"track","id":"' + String(i).padStart(4, "0") + '","net":"FILLER NET"}\n').join(""), {knownKinds:["track"]});

// The same answers, for LF and CRLF files, with text beyond ASCII, escapes and a row written with other spacing.
function sameAnswers(packed) {
  const options = {knownKinds:["track","netlabel"], nativeField: () => undefined};
  const lf = '{"kind":"pcb","formatVersion":"2.0","id":"board"}\n' +
    '{"kind":"track","id":"a","order":"K","points":[[1,2],[3,4]]}\n' +
    '{"kind":"track","id":"b","net":"\u00b5\u03a9 \\"quoted\\""}\n' +
    '{"kind":"netlabel","id":"c","extra": { "z" : 1.20e2, "list": [1,  2] },"text":"SENSE"}\n' +
    '{"id":"d","kind":"futureRank","payload" : 1.0}\n' +
    '{"kind":"track","id":"e","order":"V"}\n';
  for (const source of [lf, lf.replaceAll("\n", "\r\n")]) {
    const kept = F.parse(utf8.encode(source), options), file = F.parse(utf8.encode(source), options);
    const store = released();
    store.release(file);
    if (packed) {
      store.release(F.parse(utf8.encode(decoder.decode(F.serialize(filler)))));
      while (store.pack());
      assert.ok(store.count.deflated);
    }
    assert.equal(text(file), source);
    assert.equal(!!store.count.inflated, packed);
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
  released().release(file);
  assert.deepEqual([...file.records(new Set(["netlabel"]))].map(row => row.id), ["c"]);
}

// A block holds rows of several files, and one that is not full waits for more. A walk inflates each block once and
// keeps the last alone; whole keeps every block it reads, until it ends.
function blocks() {
  const member = (id, from, count) => F.parse('{"kind":"pcb","formatVersion":"2.0","id":"' + id + '"}\n' + Array.from({length:count}, (_, i) =>
    '{"kind":"track","id":"' + String(from + i).padStart(6, "0") + '","net":"\u03a9 ' + i * 7919 + '"}\n').join(""), {knownKinds:["track"]});
  const files = [member("one", 0, 100), member("two", 100, 100), member("three", 200, 2000)], texts = files.map(text);
  const store = released(), {count} = store;
  store.release(files[0]);
  assert.equal(store.pack(), false);
  assert.equal(count.deflated, 0, "less than a block is left as it is");
  store.release(files[1]); store.release(files[2]);
  while (store.pack());
  const packed = count.deflated;
  assert.ok(packed >= 5 && packed <= Math.ceil(texts.join("").length * 1.1 / 16384), "blocks are full: " + packed);
  for (const file of files) store.release(file); // released before: nothing waits twice
  while (store.pack());
  assert.equal(count.deflated, packed);
  const inflations = work => { count.inflated = 0; work(); return count.inflated; };
  assert.equal(inflations(() => { text(files[0]); text(files[1]); }), 1, "small files share a block");
  text(files[2]); // its last block is the one kept now, so the next walk reads them all
  const walk = inflations(() => assert.equal(text(files[2]), texts[2]));
  assert.equal(walk, packed, "a walk reads each block once");
  assert.equal(inflations(() => { text(files[2]); text(files[2]); }), 2 * walk, "a walk leaves only its last block");
  assert.equal(inflations(() => { files[0].get("000001"); files[0].get("000002"); }), 1);
  const three = () => { text(files[2]); text(files[2]); [...files[2].records()]; };
  assert.equal(inflations(() => store.whole(three)), walk - 1, "the first is open already");
  assert.throws(() => store.whole(() => { three(); throw Error("stopped"); }), /stopped/);
  assert.equal(inflations(() => { text(files[2]); text(files[2]); }), 2 * walk, "nothing is kept after it");
  // Edited rows wait as text, and the rows beside them stay packed.
  const edited = F.applyDelta(files[2], {put:[{kind:"track", id:"000300", net:"EDITED"}], remove:["000301"]}).file;
  store.release(edited);
  assert.equal(store.pack(), false);
  assert.equal(count.deflated, packed);
  assert.equal(text(edited), texts[2].replace(/(\{"kind":"track","id":"000300","net":")[^"]*("\}\n)[^\n]*\n/, "$1EDITED$2"));
  assert.equal(text(files[2]), texts[2]);
}

// The folder worker packs once the editor has asked for nothing for a while, and stops for a request after a few
// milliseconds. A private draft, a frozen revision's bytes and an edit of many rows read rows more than once, and
// inflate each block once.
async function workerPacks() {
  const design = Waffle.project("Packed"), board = {...Waffle.sheet("pcb", "Board"), id:"board"};
  board.items = Array.from({length:3000}, (_, i) => ({kind:"track", id:"track-" + i, layer:"Top", net:"N" + i % 50, width:0.15, points:[[i / 100, 1], [i / 100, 2]]}));
  design.documents = [board];
  const {manifest, manifestPath, files} = M.fromEditor(design), {path, file} = files.find(row => row.file.header.kind === "pcb");
  const record = (path, file) => { const bytes = F.serialize(file); return {path, bytes, sha256:F.sha256(bytes)}; };
  const keep = Object.fromEntries(["self", "importScripts", "setTimeout", "clearTimeout", "performance", "WaffleImportFormats"].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const install = (name, value) => Object.defineProperty(globalThis, name, {value, configurable:true, writable:true});
  const answers = [], inflate = WaffleImportFormats.inflate;
  const timers = new Set();
  let clock = 0, inflated = 0;
  try {
    install("self", {postMessage:value => answers.push(value)});
    install("importScripts", () => {});
    install("setTimeout", (run, wait = 0) => { const timer = {run, wait}; timers.add(timer); return timer; });
    install("clearTimeout", timer => { timers.delete(timer); });
    install("performance", {now:() => clock++}); // each look at the clock is a millisecond
    install("WaffleImportFormats", {...WaffleImportFormats, inflate:(...args) => { inflated++; return inflate(...args); }});
    // The worker's own file, run as the worker runs it, with this process's modules.
    Function(require("node:fs").readFileSync(require("../support/app-source-paths.cjs").appFile("folder-project-worker.js"), "utf8"))();
    let requestId = 0;
    const ask = async message => {
      await self.onmessage({data:{...message, requestId:++requestId}});
      const answer = answers.filter(row => row.requestId === requestId && !row.chunk).at(-1);
      assert.ok(answer.ok, answer.error);
      return answer.result;
    };
    const root = await ask({op:"manifest", record:record(manifestPath, manifest)});
    await ask({op:"owner", record:record(path, file), ref:root.members.find(row => row.id === "board")});
    const change = {id:"board", kind:"pcb", put:[{...board.items[7], width:0.3}], remove:[]};
    const draft = () => ask({op:"draftOwners", changes:[{...change, seq:1}], attachments:[]});
    const before = await draft();
    assert.equal(inflated, 0, "nothing is packed before the worker is idle");
    assert.equal(timers.size, 1, "each request puts packing off again");
    assert.ok([...timers][0].wait >= 100, "a request puts packing off");
    let slices = 0;
    for (const timer of timers) { timers.delete(timer); timer.run(); slices++; }
    assert.ok(slices > 1, "packing stops for the requests that wait");
    const after = await draft(), drafted = inflated;
    assert.deepEqual(after, before);
    inflated = 0;
    const saved = await ask({op:"savedOwners", ids:["board"]});
    assert.deepEqual(saved.board.bytes, F.serialize(file));
    assert.ok(drafted > 5 && inflated === drafted, "each block is inflated once: " + drafted + ", " + inflated);
    inflated = 0;
    const many = Array.from({length:300}, (_, i) => ({...board.items[i * 1597 % 3000], width:0.3}));
    assert.equal((await ask({op:"plan", changes:[{...change, put:many}], attachments:[]})).plan.length, 1);
    assert.ok(inflated <= drafted, "an edit of many rows inflates no block twice: " + inflated);
    inflated = 0;
    const {plan} = await ask({op:"plan", changes:[change], attachments:[]});
    assert.equal(plan[0].splice.edits.length, 1);
    assert.ok(inflated <= 2, "a save inflates the block of the row it changes: " + inflated);
  } finally {
    for (const [name, old] of Object.entries(keep)) if (old) Object.defineProperty(globalThis, name, old); else delete globalThis[name];
  }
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
  const opened = (used() - before) / length;
  while (engine.packText());
  const packed = (used() - before) / length, put = board.items.map(item => ({...item, width:0.2}));
  let planned = await engine.run({op:"plan", changes:[{id:"board", kind:"pcb", put, remove:[]}], attachments:[]});
  put.length = 0;
  const [entry] = planned.plan;
  await engine.run({op:"accepted", token:planned.token, hashes:{[entry.path]:"0".repeat(64)}});
  planned = null; entry.splice = null;
  const saved = (used() - before) / length;
  while (engine.packText());
  const repacked = (used() - before) / length;
  console.log("kept bytes per byte of file: opened " + opened.toFixed(2) + ", packed " + packed.toFixed(2) +
    ", after every row was saved " + saved.toFixed(2) + ", packed " + repacked.toFixed(2));
  // Two for the text, which one character of it makes two bytes each if any row keeps the whole file, and one for a
  // row's fields. The parsed records are two more.
  assert.ok(opened < 3.3, "an opened file keeps its rows' text alone: " + opened);
  assert.ok(saved < 3.3, "a saved file keeps its rows' text alone: " + saved);
  assert.ok(packed < 2.1, "packed rows keep a part of their text: " + packed);
  assert.ok(repacked < 2.1, "and so do the rows of a save: " + repacked);
}

require("../support/async-suite.cjs")(async () => {
  sameAnswers(false);
  sameAnswers(true);
  blocks();
  if (gc) { await workerPacks(); await keptBytes(); }
});
