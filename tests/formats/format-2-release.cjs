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

// A store with the worker's own codec, keeping what each block was made from and counting the blocks inflated.
function released({deflate = bytes => bytes} = {}) {
  const count = {inflated:0, blocks:[]}, store = F.releasedText();
  store.start({
    deflate(bytes) {
      count.blocks.push(decoder.decode(bytes));
      const writer = new WaffleZipDeflate({level:6}), first = writer.append(deflate(bytes, count.blocks.length)), last = writer.flush();
      return Uint8Array.from([...first, ...last]);
    },
    inflate(bytes, length) { count.inflated++; return WaffleImportFormats.inflate(bytes, length, length, true); },
  });
  return {...store, count};
}
const trackRow = (id, length) => { const head = '{"kind":"track","id":"' + id + '","net":"'; return head + "x".repeat(length - head.length - 3) + '"}\n'; };
const member = (id, rows) => F.parse('{"kind":"pcb","formatVersion":"2.0","id":"' + id + '"}\n' + rows.join(""), {knownKinds:["track"]});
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
      assert.ok(store.count.blocks.length);
      store.count.inflated = 0;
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
  F.releasedText().release(file);
  assert.deepEqual([...file.records(new Set(["netlabel"]))].map(row => row.id), ["c"]);
}

// A block holds whole rows of any files, up to its size; the rows that do not fill one wait for more, and a row larger
// than a block stays text.
function blocks() {
  const some = (from, count) => Array.from({length:count}, (_, i) =>
    '{"kind":"track","id":"' + String(from + i).padStart(6, "0") + '","net":"\u03a9 ' + i * 7919 + '"}\n');
  const store = released(), {count} = store, large = trackRow("000150", 40000);
  const files = [member("one", some(0, 100)), member("two", [...some(100, 50), large, ...some(151, 50)]), member("three", some(300, 2000))];
  const texts = files.map(text), pack = () => { while (store.pack()); };
  store.release(files[0]);
  assert.equal(store.pack(), false);
  assert.equal(count.blocks.length, 0, "less than a block is left as it is");
  store.release(files[1]); store.release(files[2]);
  pack();
  assert.deepEqual(files.map(text), texts);
  assert.ok(count.blocks[0].includes('"000099"') && count.blocks[0].includes('"000100"'), "small files share a block");
  assert.ok(count.blocks.every(block => utf8.encode(block).length <= 16384) && !count.blocks.join("").includes(large));
  assert.ok(count.blocks.slice(0, -1).every(block => utf8.encode(block).length > 16384 - 200), "a block is filled");
  count.inflated = 0;
  assert.equal(files[1].get("000150").net.length, 40000 - 40);
  assert.equal(count.inflated, 0, "a large row is text");
  files[0].get("000001"); files[0].get("000001");
  assert.equal(count.inflated, 2, "a read outside a request keeps nothing");
  const packed = count.blocks.length;
  for (const file of files) store.release(file); // released before: nothing waits twice
  pack();
  assert.equal(count.blocks.length, packed);
  // The rows left over go into the next block, with an edited row.
  const left = [...F.lines(files[2])].filter(line => !count.blocks.join("").includes(line)).slice(1);
  assert.ok(left.length);
  const edited = F.applyDelta(files[2], {put:[{kind:"track", id:"000300", net:"EDITED"}], remove:["000301"]}).file, more = member("four", some(5000, 400));
  store.release(edited);
  assert.equal(store.pack(), false);
  store.release(more);
  pack();
  assert.ok(count.blocks[packed].startsWith(left.join("") + '{"kind":"track","id":"000300","net":"EDITED"}\n'), "rows left over are packed next");
  assert.equal(text(edited), texts[2].replace(/(\{"kind":"track","id":"000300","net":")[^"]*("\}\n)[^\n]*\n/, "$1EDITED$2"));
  assert.deepEqual(files.map(text), texts);
}

// Whatever goes wrong with a block, each row still answers from its text, pack's caller hears of it once, and nothing is
// packed after it.
function packingFails() {
  const rows = Array.from({length:1000}, (_, i) => trackRow(String(i).padStart(4, "0"), 100));
  const wrong = {
    "a deflate that throws": bytes => { throw Error("deflate failed " + bytes.length); },
    "a block that reads back as other text": bytes => bytes.map(byte => byte === 120 ? 121 : byte),
    "a block that reads back shorter": bytes => bytes.subarray(1),
  };
  for (const [name, change] of Object.entries(wrong)) {
    const file = member("failing", rows), wanted = text(file), errors = [];
    const store = released({deflate:(bytes, block) => block === 2 ? change(bytes) : bytes});
    store.release(file);
    for (let i = 0; i < 20; i++) try { while (store.pack()); } catch (error) { errors.push(error.message); }
    assert.equal(errors.length, 1, name + ": " + errors);
    assert.equal(text(file), wanted, name);
    store.release(member("later", rows));
    assert.equal(store.pack(), false, name);
    assert.equal(store.count.blocks.length, 2, name);
  }
}

// The two scripts packing uses, as the engine calls them: a block with bytes after its end is not accepted.
function engineCodec() {
  const {inflate} = WaffleImportFormats, Deflate = WaffleZipDeflate, file = member("codec", Array.from({length:300}, (_, i) => trackRow(String(i).padStart(4, "0"), 100)));
  const calls = [];
  let trailing = 0;
  const codec = {releasedText:() => { const store = F.releasedText(); return {...store, start(value) { store.start(value); store.release(file); }}; }};
  const pack = () => { const engine = E.create(codec); engine.startPacking(); return engine.packText(); };
  globalThis.WaffleImportFormats = {...WaffleImportFormats, inflate:(bytes, ...limits) => { calls.push(limits); return inflate(bytes, ...limits); }};
  globalThis.WaffleZipDeflate = function (options) {
    const writer = new Deflate(options);
    return {append:bytes => writer.append(bytes), flush:() => Uint8Array.from([...writer.flush(), ...new Array(trailing).fill(0)])};
  };
  try {
    trailing = 1;
    assert.throws(pack, /trailing bytes/);
    calls.length = trailing = 0;
    for (const row of file.records()) assert.equal(row.net.length, 100 - 38);
    const again = member("codec2", Array.from({length:300}, (_, i) => trackRow(String(i).padStart(4, "0"), 100)));
    const store = F.releasedText(), engine = E.create({releasedText:() => store});
    engine.startPacking(); store.release(again);
    assert.equal(engine.packText(), false);
    assert.deepEqual(calls, [[16300, 16300, true]], "a block is read for its exact length");
  } finally { globalThis.WaffleImportFormats = {...WaffleImportFormats, inflate}; globalThis.WaffleZipDeflate = Deflate; }
}

const record = (path, file) => { const bytes = F.serialize(file); return {path, bytes, sha256:F.sha256(bytes)}; };
function boards(count, rows) {
  const design = Waffle.project("Packed");
  design.documents = Array.from({length:count}, (_, k) => ({...Waffle.sheet("pcb", "Board " + k), id:"board-" + k, items:Array.from({length:rows}, (_, i) =>
    ({kind:"track", id:"track-" + k + "-" + String(i).padStart(5, "0"), layer:"Top", net:"N" + i % 50, width:0.15, points:[[i / 100, 1], [i / 100, 2]]}))}));
  const {manifest, manifestPath, files} = M.fromEditor(design);
  return {items:design.documents[0].items, root:record(manifestPath, manifest), files:new Map(files.map(row => [row.path, record(row.path, row.file)]))};
}

// Every request that reads saved rows inflates each block it reads once, also after a save of scattered rows, whose
// blocks alternate with the older ones in a walk of the file. Nothing stays inflated after it.
async function requestsInflateOnce() {
  const {items, root, files} = boards(2, 3000), {inflate} = WaffleImportFormats, plain = WaffleImportFormats;
  let total = 0, distinct = new Set();
  globalThis.WaffleImportFormats = {...plain, inflate:(bytes, ...rest) => { total++; distinct.add(bytes); return inflate(bytes, ...rest); }};
  try {
    const engine = E.create(), control = E.create(), both = async message => { await control.run(message); return engine.run(message); };
    engine.startPacking();
    const {members} = await both({op:"manifest", record:root}), pack = () => { while (engine.packText()); };
    for (const ref of members) await both({op:"owner", ref, record:files.get(ref.path)});
    pack();
    const scatter = (count, width) => Array.from({length:count}, (_, i) => ({...items[i * 1597 % items.length], width}));
    const change = (put, more) => ({id:"board-0", kind:"pcb", put, remove:[], ...more});
    const {owner} = await engine.run({op:"savedOwner", id:"board-0"}), settings = {...owner, memo:"A memo"};
    delete settings.items;
    const [ref] = members, seen = {};
    async function all(when) {
      const requests = {
        "save of a row": {op:"plan", changes:[change(scatter(1, 0.3))], attachments:[]},
        "save of scattered rows": {op:"plan", changes:[change(scatter(300, 0.3))], attachments:[]},
        "save of the settings": {op:"plan", changes:[change([], {settings, copperBases:[]})], attachments:[]},
        "draft": {op:"draftOwners", changes:[change(scatter(1, 0.3), {seq:1})], attachments:[]},
        "savedOwners": {op:"savedOwners", ids:["board-0", "board-1"]},
        "designFiles": {op:"designFiles", changes:[], attachments:[]},
        "designFiles of an edit": {op:"designFiles", changes:[change(scatter(300, 0.3))], attachments:[]},
        "matchesSaved": {op:"matchesSaved", change:change(scatter(300, 0.15))},
        "savedOwner": {op:"savedOwner", id:"board-0"},
        "followDesign": {op:"followDesign", previous:true},
        "restoreMember": {op:"restoreMember", id:"board-0"},
        "resolveExternal": {op:"resolveExternal", id:ref.id, choice:"merge", change:change(scatter(300, 0.3), {id:ref.id})},
      };
      await both({op:"owner", install:false, ref, record:files.get(ref.path)});
      pack();
      for (const [name, message] of Object.entries(requests)) {
        const wanted = await control.run(message);
        total = 0; distinct = new Set();
        const answer = await engine.run(message);
        assert.ok(total, name + when + " reads packed rows");
        assert.equal(total, distinct.size, name + when + " inflates a block once");
        seen[name + when] = total;
        delete wanted?.token; delete answer?.token;
        assert.deepEqual(answer, wanted, name + when);
      }
      await both({op:"dropExternal", id:ref.id});
    }
    await all("");
    const message = {op:"plan", changes:[change(scatter(300, 0.4))], attachments:[]};
    for (const each of [control, engine]) {
      const {token, plan} = await each.run(message);
      await each.run({op:"accepted", token, hashes:{[plan[0].path]:"0".repeat(64)}});
    }
    pack();
    await all(" after a save");
    assert.ok(seen["followDesign after a save"] > seen.followDesign);
    total = 0;
    await engine.run({op:"savedOwner", id:"board-0"});
    await assert.rejects(engine.run({op:"draftOwners", changes:[change([{...items[0], width:0.3}, items[0]])], attachments:[]}), /repeats a record ID/);
    const first = total;
    await engine.run({op:"savedOwner", id:"board-0"});
    assert.ok(total > first, "nothing stays inflated after a request, or one that failed");
  } finally { globalThis.WaffleImportFormats = plain; }
}

// The folder worker's own file, run as the worker runs it, with this process's modules and a clock of the test's.
async function withWorker(design, {timers = true, missing = null, deflate = null}, use) {
  const names = ["self", "importScripts", "setTimeout", "clearTimeout", "performance", "WaffleZipDeflate"];
  const keep = names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  const install = (name, value) => Object.defineProperty(globalThis, name, {value, configurable:true, writable:true});
  const answers = [], waits = new Set(), imported = [];
  let clock = 0, requestId = 0;
  try {
    install("self", {postMessage:value => answers.push(value)});
    install("importScripts", (...files) => { for (const file of files) { if (missing && file.endsWith(missing)) throw Error("Could not load " + missing); imported.push(file); } });
    install("setTimeout", timers ? (run, wait = 0) => { const timer = {run, wait}; waits.add(timer); return timer; } : undefined);
    install("clearTimeout", timers ? timer => { waits.delete(timer); } : undefined);
    install("performance", timers ? {now:() => clock++} : undefined); // each look at the clock is a millisecond
    if (deflate) install("WaffleZipDeflate", deflate);
    Function(require("node:fs").readFileSync(require("../support/app-source-paths.cjs").appFile("folder-project-worker.js"), "utf8"))();
    const {items, root, files} = design;
    const ask = async message => {
      await self.onmessage({data:{...message, requestId:++requestId}});
      const answer = answers.filter(row => row.requestId === requestId && !row.chunk).at(-1);
      assert.ok(answer.ok, answer.error);
      return answer.result;
    };
    const idle = () => { let slices = 0; for (const timer of waits) { waits.delete(timer); timer.run(); slices++; } return slices; };
    const {members:[ref]} = await ask({op:"manifest", record:root});
    await ask({op:"owner", ref, record:files.get(ref.path)});
    const change = {id:ref.id, kind:"pcb", put:[{...items[7], width:0.3}], remove:[]};
    const saves = async () => {
      assert.equal((await ask({op:"plan", changes:[change], attachments:[]})).plan[0].splice.edits.length, 1);
      return ask({op:"draftOwners", changes:[{...change, seq:1}], attachments:[]});
    };
    await use({waits, idle, saves, imported, failures:() => answers.filter(row => row.packingFailed)});
  } finally {
    for (const [name, old] of keep) if (old) Object.defineProperty(globalThis, name, old); else delete globalThis[name];
  }
}
// It packs once the editor has asked for nothing for a while, and stops for a request after a few milliseconds. A
// failure of packing, whichever, is reported once and leaves every save and draft as it was.
async function workerPacks() {
  const design = boards(1, 3000);
  let wanted;
  await withWorker(design, {timers:false}, async ({saves, imported, failures}) => {
    wanted = await saves();
    assert.ok(!imported.some(file => file.endsWith("zipjs-deflate.js")) && !failures().length, "a host without timers does not pack");
  });
  await withWorker(design, {}, async ({waits, idle, saves, failures}) => {
    assert.deepEqual(await saves(), wanted);
    assert.equal(waits.size, 1, "each request puts packing off again");
    assert.ok([...waits][0].wait >= 100, "a request puts packing off");
    assert.ok(idle() > 1, "packing stops for the requests that wait");
    assert.deepEqual(await saves(), wanted);
    assert.equal(failures().length, 0);
  });
  for (const missing of ["sexpr.js", "zipjs-deflate.js"]) await withWorker(design, {missing}, async ({waits, saves, failures}) => {
    assert.deepEqual(await saves(), wanted);
    assert.equal(waits.size, 0);
    assert.deepEqual(failures().map(row => row.packingFailed), ["Could not load " + missing]);
  });
  let made = 0;
  const Deflate = WaffleZipDeflate;
  await withWorker(design, {deflate:function (options) { if (++made === 3) throw Error("no memory"); return new Deflate(options); }}, async ({idle, saves, failures}) => {
    for (let i = 0; i < 5; i++) { idle(); assert.deepEqual(await saves(), wanted); }
    assert.deepEqual(failures().map(row => row.packingFailed), ["no memory"]);
    assert.equal(made, 3);
  });
}

// The page keeps the worker whose packing failed: it notes the failure, and the next request is answered.
async function pageGoesOn() {
  require(require("../support/app-source-paths.cjs").appFile("folder-project.js"));
  const keep = ["WaffleWorkerPool", "WaffleDiagnostics"].map(name => [name, globalThis[name]]), noted = [], {warn} = console;
  const worker = {postMessage:({requestId}) => queueMicrotask(() => worker.onmessage({data:{requestId, ok:true, result:"answer"}})), terminate() { noted.push("terminated"); }};
  globalThis.WaffleWorkerPool = {script:() => worker};
  globalThis.WaffleDiagnostics = {record:kind => noted.push(kind)};
  console.warn = message => noted.push(message);
  try {
    const io = WaffleFolderProject.workerIO();
    worker.onmessage({data:{packingFailed:"no memory"}});
    assert.deepEqual(noted, ["worker", "The project worker stopped packing saved text: no memory"]);
    assert.equal(await io.run("plan"), "answer");
  } finally { console.warn = warn; for (const [name, value] of keep) globalThis[name] = value; }
}

// In the packaged worker a script that failed to run is run again by the next request that asks for it.
async function packagedScriptsRetry() {
  const vm = require("node:vm"), {appFile} = require("../support/app-source-paths.cjs"), posted = [], timers = [];
  const page = vm.createContext({});
  vm.runInContext(require("node:fs").readFileSync(appFile("folder-project-worker-source.js"), "utf8"), page);
  const w = vm.createContext({TextDecoder, TextEncoder, atob, btoa, crypto:globalThis.crypto, performance, setTimeout:run => timers.push(run), clearTimeout() {}});
  w.self = w; w.postMessage = message => posted.push(message);
  let tries = 0, value;
  Object.defineProperty(w, "WaffleZipDeflate", {configurable:true, get:() => value, set(next) { if (!tries++) throw Error("no memory"); value = next; }});
  vm.runInContext(page.WaffleFolderProjectWorkerSource, w);
  assert.deepEqual(posted.map(row => row.packingFailed), ["no memory"]);
  // A STEP model needs the encoder that did not load.
  const step = utf8.encode("ISO-10303-21;\nEND-ISO-10303-21;\n");
  await w.onmessage({data:{requestId:1, op:"draftBinary", record:{path:"m", data:E.dataOf(WaffleFormat2Models.encode(step))}, asset:{kind:"model", sha256:F.sha256(step), byteLength:step.length}}});
  assert.ok(posted.at(-1).ok, posted.at(-1).error);
  assert.ok(value, "the encoder is loaded after all");
}

// What the worker keeps for a board of many short tracks, one of them on a net with a character beyond Latin-1.
async function keptBytes() {
  const count = 40000, design = Waffle.project("Kept"), board = {...Waffle.sheet("pcb", "Board"), id:"board"};
  board.items = Array.from({length:count}, (_, i) => ({kind:"track", id:"track-" + i, layer:"Top", net:i ? "N" + i % 50 : "\u03a9",
    width:0.15, points:[[i / 100, 1], [i / 100, 2], [i / 100 + 1, 3]]}));
  design.documents = [board];
  const {manifest, manifestPath, files} = M.fromEditor(design), {path, file} = files.find(row => row.file.header.kind === "pcb");
  // The last row is one this version does not know, with spacing of its own.
  const bytes = utf8.encode(decoder.decode(F.serialize(file)) + '{"kind":"futureRow", "id":"zz","rank" : 1.0}\n');
  const engine = E.create();
  engine.startPacking();
  const root = await engine.run({op:"manifest", record:record(manifestPath, manifest)});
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
  packingFails();
  engineCodec();
  await requestsInflateOnce();
  if (gc) { await workerPacks(); await pageGoesOn(); await packagedScriptsRetry(); await keptBytes(); }
});
