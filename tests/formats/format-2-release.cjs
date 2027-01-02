"use strict";
const {assert, deq, ok, loadFormat2, utf8, fileText, physText, makeRec, applySplices} = require("../support/format2-test.cjs");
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
// Edits of a packed file against the same rows written new: many at once, one at a time, into full blocks, past both
// ends, and with rows larger than a block that do and do not compress.
function sameAsNew() {
  let seed = 5; const rnd = n => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296 * n | 0;
  const chars = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/", text = (n, kinds) => Array.from({length: n}, () => chars[rnd(kinds)]).join("");
  const track = id => ({kind: "track", id, net: "N" + rnd(20), ...(rnd(2) && {order: ["V", "K", "Zz", "a"][rnd(4)], value: {order: "zzzz"}})});
  const header = {kind: "pcb", formatVersion: "2.0", id: "board"}, all = new Map(Array.from({length: 900}, (_, i) => [text(6, 64), i]).map(([id]) => [id, track(id)]));
  all.set("big", {kind: "copperRegion", id: "big", order: "V", value: {data: text(1250000, 64)}}); all.set("flat", {kind: "copperRegion", id: "flat", value: {data: text(300000, 1), net: "\u03a9"}});
  let file = F.parse(F.serialize(F.create(header, all.values())));
  for (const count of [1, 1, 1, 40, 400, 1, 900, 3]) {
    F.release(file); const ids = [...all.keys()], put = new Map(), remove = new Set(), bytes = F.serialize(file);
    for (let i = 0; i < count; i++) { const id = rnd(3) ? ids[rnd(ids.length)] : ["", "0", "zzzz"][rnd(3)] + text(6, 64); if (rnd(4)) { remove.delete(id); put.set(id, track(id)); } else if (!put.has(id)) remove.add(id); }
    const next = F.applyDelta(file, {put: [...put.values()], remove: [...remove]});
    for (const id of remove) all.delete(id); for (const [id, r] of put) all.set(id, r);
    const fresh = F.create(header, all.values()), some = [...put.keys(), ...remove, "big", "flat"];
    F.release(next.file); ok(Buffer.from(F.serialize(next.file)).equals(F.serialize(fresh)), "bytes after " + count);
    deq([next.file.size, next.file.byteLength, next.file.tailOrder, some.map(id => [next.file.get(id), next.file.countRange("", id)])], [fresh.size, fresh.byteLength, fresh.tailOrder, some.map(id => [fresh.get(id), fresh.countRange("", id)])]);
    ok(physText(next.file) === applySplices(bytes, next.splices), "splices after " + count); file = next.file;
  }
}
async function keptBytes() {
  const design = Waffle.project("Kept"), board = {...Waffle.sheet("pcb", "Board"), id: "board"};
  board.items = Array.from({length: 40000}, (_, i) => ({kind: "track", id: "track-" + i, layer: "Top", net: i ? "N" + i % 50 : "\u03a9",
    width: 0.15, points: [[i / 100, 1], [i / 100, 2], [i / 100 + 1, 3]]}));
  design.documents = [board]; const {manifest, manifestPath, files} = M.fromEditor(design), {path, file} = files.find(r => r.file.header.kind === "pcb");
  const bytes = utf8(fileText(file) + '{"kind":"futureRow", "id":"zz","rank" : 1.0}\n'), engine = E.create();
  const root = await engine.run({op: "manifest", record: makeRec(manifestPath, manifest)}), ref = root.members.find(r => r.id === "board");
  const used = () => { gc(); gc(); const m = process.memoryUsage(); return m.heapUsed + m.external; }, before = used();
  const packed = () => new Promise(r => setTimeout(r, 20)); await engine.run({op: "owner", record: makeRec(path, bytes), ref}); await packed();
  const opened = (used() - before) / bytes.length, put = board.items.map(i => ({...i, width: 0.2}));
  let planned = await engine.run({op: "plan", changes: [{id: "board", kind: "pcb", put, remove: []}], attachments: []});
  put.length = 0; const [entry] = planned.plan; await engine.run({op: "accepted", token: planned.token, hashes: {[entry.path]: "0".repeat(64)}});
  planned = null; entry.splice = null; await packed(); const saved = (used() - before) / bytes.length;
  console.log("kept bytes per byte of file: opened " + opened.toFixed(2) + ", after every row was saved " + saved.toFixed(2));
  ok(opened < 1 && saved < 1, "opened=" + opened + " saved=" + saved);
}
async function deferredPacking() {
  const design = Waffle.project("Defer"), board = {...Waffle.sheet("pcb", "Board"), id: "board"};
  board.items = [{kind: "track", id: "t1", layer: "Top", net: "A", width: 0.2, points: [[1, 1], [4, 1]]}];
  design.documents = [board];
  const {manifest, manifestPath, files} = M.fromEditor(design), {path: boardPath, file} = files.find(r => r.file.header.kind === "pcb");
  const bytes = F.serialize(file), released = [], queued = [];
  const spyCodec = {...F, release(target) { released.push(target); return F.release(target); }};

  // With defer: packing is handed to the caller's scheduler instead of running synchronously.
  const deferred = E.create({codec: spyCodec, model: M, defer: fn => queued.push(fn)});
  const root = await deferred.run({op: "manifest", record: makeRec(manifestPath, manifest)}), ref = root.members.find(r => r.id === "board");
  await deferred.run({op: "owner", record: makeRec(boardPath, bytes), ref});
  deq([released.length, queued.length], [0, 1]);
  queued.shift()();
  deq(released.length, 1);
  const planned = await deferred.run({op: "plan", changes: [{id: "board", kind: "pcb", put: [{...board.items[0], width: 0.3}], remove: []}], attachments: []});
  const [entry] = planned.plan;
  await deferred.run({op: "accepted", token: planned.token, hashes: {[entry.path]: "1".repeat(64)}});
  deq([released.length, queued.length], [1, 1]);
  queued.shift()();
  deq(released.length, 2);

  // Without defer: synchronous callers release immediately without scheduling timers.
  const sync = E.create(spyCodec, M);
  await sync.run({op: "manifest", record: makeRec(manifestPath, manifest)});
  await sync.run({op: "owner", record: makeRec(boardPath, bytes), ref});
  deq(released.length, 3);
  const syncPlan = await sync.run({op: "plan", changes: [{id: "board", kind: "pcb", put: [{...board.items[0], width: 0.4}], remove: []}], attachments: []});
  await sync.run({op: "accepted", token: syncPlan.token, hashes: {[syncPlan.plan[0].path]: "2".repeat(64)}});
  deq(released.length, 4);

  if (!globalThis.process?.versions?.node) return;
  // Cold folder-project-worker: keeps 3D model codec on demand and schedules packing after postMessage.
  const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm"), {appFile} = require("../support/app-source-paths.cjs");
  const workerPath = appFile("folder-project-worker.js"), workerDir = path.dirname(workerPath);
  const recOf = (p, raw) => ({path: p, sha256: F.sha256(raw), data: E.dataOf(raw), length: raw.length});
  const manifestBytes = F.serialize(manifest);
  const step = utf8("ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n");
  const part = {id: "p1", name: "Part", symbol: {pins: [], shapes: []}, footprint: {name: "P", pads: [], shapes: [], model3d: {file: "p.step", stepText: "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n"}}};
  const withModel = Waffle.project("WithModel", [part]);
  const modelRef = {sha256: F.sha256(step), mediaType: "model/step", byteLength: step.length};
  const gzip = require("node:zlib").gzipSync(step);
  // Write canonical OS byte (255) and XFL (2) to match WaffleFormat2Models header check.
  gzip[8] = 2; gzip[9] = 255;
  const gzipBytes = new Uint8Array(gzip);
  function startColdWorker() {
    const loaded = [], replies = [], timers = [];
    const scope = vm.createContext({
      TextDecoder, TextEncoder, atob, btoa, crypto: require("node:crypto").webcrypto,
      setTimeout: fn => { timers.push(fn); return timers.length; },
      postMessage: msg => replies.push(msg),
    });
    scope.self = scope;
    scope.importScripts = (...names) => {
      for (const name of names) {
        const full = path.resolve(workerDir, name);
        loaded.push(path.basename(full));
        vm.runInContext(fs.readFileSync(full, "utf8"), scope, {filename: full});
      }
    };
    scope.importScripts(path.basename(workerPath));
    let req = 0;
    const ask = async (op, msg, reader) => {
      const requestId = ++req;
      let cursor = replies.length;
      const done = scope.onmessage({data: {requestId, op, ...msg}});
      while (reader) {
        await Promise.resolve();
        let handled = false;
        while (cursor < replies.length) {
          const m = replies[cursor++];
          if (m.requestId === requestId && m.readId !== undefined) {
            handled = true;
            await scope.onmessage({data: {requestId, readId: m.readId, record: reader(m.path, m.ref)}});
          }
        }
        if (replies.some(r => r.requestId === requestId && typeof r.ok === "boolean")) break;
        if (!handled) await new Promise(r => setImmediate(r));
      }
      await done;
      const reply = replies.find(r => r.requestId === requestId && typeof r.ok === "boolean");
      ok(reply?.ok, op + ": " + reply?.error);
      return reply.result;
    };
    return {loaded, timers, ask};
  }

  // 1. Cold worker: deferred packing on owner + accepted, on-demand decode vs encode, closure via manifest.
  {
    const w = startColdWorker();
    const workerRoot = await w.ask("manifest", {record: recOf(manifestPath, manifestBytes)});
    const workerRef = workerRoot.members.find(r => r.id === "board");
    deq(w.timers.length, 0);
    await w.ask("owner", {record: recOf(boardPath, bytes), ref: workerRef});
    ok(w.timers.length === 1, "worker schedules packing via setTimeout on owner");
    ok(!w.loaded.includes("format-2-models.js") && !w.loaded.includes("zipjs-deflate.js"), "3D model codec stays unloaded when unused");
    w.timers.shift()();
    const workerPlan = await w.ask("plan", {changes: [{id: "board", kind: "pcb", put: [{...board.items[0], width: 0.35}], remove: []}], attachments: []});
    await w.ask("accepted", {token: workerPlan.token, hashes: {[workerPlan.plan[0].path]: "3".repeat(64)}});
    ok(w.timers.length === 1, "worker schedules packing via setTimeout on accepted");
    ok(!w.loaded.includes("format-2-models.js") && !w.loaded.includes("zipjs-deflate.js"), "plain save keeps 3D model codec unloaded");
    w.timers.shift()();
    const decoded = await w.ask("readModel", {modelRef}, p => (ok(p === M.modelPath(modelRef)), recOf(p, gzipBytes)));
    ok(Buffer.from(decoded.bytes).equals(step), "readModel decodes STEP on demand");
    ok(w.loaded.includes("format-2-models.js") && !w.loaded.includes("zipjs-deflate.js"), "decode loads format-2-models without deflate");
    await w.ask("convert", {project: withModel, manifest: "WithModel.waffle"});
    ok(w.loaded.includes("zipjs-deflate.js"), "convert loads deflate on demand");
    await w.ask("closure", {full: true, record: recOf(manifestPath, manifestBytes)}, p => (ok(p === boardPath), recOf(p, bytes)));
    ok(w.loaded.includes("format-2-closure.js"), "closure loads format-2-closure via worker manifest");
  }

  // 2. Cold worker: decode-only draftBinary followed by plan with revisions.chunks loads deflate on demand.
  {
    const w = startColdWorker();
    const workerRoot = await w.ask("manifest", {record: recOf(manifestPath, manifestBytes)});
    const recovered = await w.ask("draftBinary", {record: recOf(M.modelPath(modelRef), gzipBytes), asset: {kind: "model", sha256: modelRef.sha256, byteLength: modelRef.byteLength}});
    ok(Buffer.from(E.bytesOf({data: recovered})).equals(step), "draftBinary decodes model on demand");
    ok(w.loaded.includes("format-2-models.js") && !w.loaded.includes("zipjs-deflate.js"), "draftBinary stays decode-only");
    const revPlan = await w.ask("plan", {
      changes: [], attachments: [],
      manifest: {...workerRoot.project, revisions: [{id: "rev-1", letter: "A", status: "released", root: "0".repeat(32)}]},
      revisions: {chunks: [["0".repeat(32), "shello"]], keep: [], entries: {"rev-1": {keep: [], fresh: true}}},
    });
    ok(w.loaded.includes("zipjs-deflate.js"), "plan with revisions.chunks loads deflate after decode-only draftBinary");
    ok(revPlan.revisionPacks.length === 1 && revPlan.payloads.some(p => p.path === "assets/" + revPlan.revisionPacks[0].ref.sha256), "revision pack staged");
  }

  // 3. Cold worker: archiveSaved followed by readModel loads zip.js only once.
  {
    const w = startColdWorker();
    await w.ask("archiveSaved", {record: recOf(manifestPath, manifestBytes)}, p => recOf(p, p === boardPath ? bytes : utf8("# ignore\n")));
    ok(w.loaded.filter(f => f === "zip.js").length === 1 && !w.loaded.includes("format-2-models.js"), "archiveSaved loads zip.js once without model codec");
    const decoded = await w.ask("readModel", {modelRef}, p => recOf(p, gzipBytes));
    ok(Buffer.from(decoded.bytes).equals(step), "readModel succeeds after archiveSaved");
    deq(w.loaded.filter(f => f === "zip.js").length, 1);
  }
}
require("../support/async-suite.cjs")(async () => { sameAnswers(); if (gc) await keptBytes(); sameAsNew(); await deferredPacking(); });
