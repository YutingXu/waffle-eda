"use strict";
// A design's owners as the page keeps them after the folder worker's reply: the values the worker sent, with one
// string for equal texts and plain doubles for a coordinate pair (folder-project.js compacted).
const assert = require("node:assert/strict"), v8 = require("node:v8");
v8.setFlagsFromString("--expose-gc"); v8.setFlagsFromString("--allow-natives-syntax");
const gc = require("node:vm").runInNewContext("gc"), plainDoubles = new Function("list", "return %HasDoubleElements(list)");
require("../../app/shell/project-io-staging/folder-project.js");

let worker;
globalThis.WaffleHost = {};
globalThis.WaffleWorkerPool = {script() { return worker = {postMessage(m) { this.sent = m; }, terminate() {}}; }};
// Replies as a real worker's arrive: each message is its own structured clone.
const reply = async (io, op, chunks, result) => {
  const done = io.run(op), post = m => worker.onmessage({data:structuredClone({requestId:worker.sent.requestId, ...m})});
  for (const chunk of chunks) post({chunk});
  post({ok:true, result});
  return done;
};
const text = (n, k) => (n + " a text some length ").repeat(6) + k;
const N = 20000, item = i => ({id:"i" + i, kind:"track", net:text("net", i % 7), points:[[i + .25, -i - .5], [i, 3], [.1, NaN], [-0, 2], [1.5, 4]], width:.2, on:null, flag:i % 2 === 0, gap:undefined,
  widths:[.5, .6, .7], one:[.5], tag:["Top", text("tag", i % 5)], deep:{at:[.3, 7], name:text("net", i % 7)}});

(async () => {
  const io = await WaffleFolderProject.conversionWorker({documents:[]}), items = Array.from({length:N}, (_, i) => item(i));
  const chunks = [items.slice(0, N / 2), items.slice(N / 2)], header = {id:"b", kind:"pcb", outline:[[.5, 0], [9, 9]], data:"x".repeat(5000), notes:[text("net", 1)]};
  gc(); const before = process.memoryUsage().heapUsed;
  const cloned = chunks.map(chunk => structuredClone(chunk));
  gc(); const loose = process.memoryUsage().heapUsed - before;
  assert.equal(cloned.length, 2);
  const {owner, path} = await reply(io, "owner", chunks, {id:"b", path:"b.wpcb", owner:header});
  cloned.length = 0; gc();
  const held = process.memoryUsage().heapUsed - before;
  // 40,000 of these texts are 12 different ones: more than 5 MB of the copies.
  assert.ok(loose - held > 5e6, "equal texts take one string: " + loose + " bytes as sent, " + held + " as kept");
  for (const i of [0, 1, N / 2, N - 1]) {
    const {points, deep} = owner.items[i];
    for (const pair of [points[0], points[2], points[4], deep.at]) assert.ok(plainDoubles(pair), "a pair with a fraction");
    // (Two whole numbers take less as they are.)
    assert.ok(!plainDoubles(points[1]) && !plainDoubles(points[3]));
  }
  assert.ok(plainDoubles(owner.outline[0]), "the owner's own settings");
  // The same values, -0, NaN and absent ones included (last: the comparison itself boxes the pairs it reads).
  assert.equal(path, "b.wpcb");
  assert.deepStrictEqual(owner, {...header, items});
  const batch = await reply(io, "owners", [], [{id:"d", owner:{id:"d", pads:[{at:[.5, .25]}]}}, {id:"e", owner:{id:"e", at:[1.5, 2]}}]);
  assert.ok(plainDoubles(batch[0].owner.pads[0].at) && plainDoubles(batch[1].owner.at), "definitions read together");
  assert.deepStrictEqual(batch.map(r => r.owner), [{id:"d", pads:[{at:[.5, .25]}]}, {id:"e", at:[1.5, 2]}]);
  io.close();
  console.log("folder-project-arrival: ok");
})().catch(error => { console.error(error); process.exitCode = 1; });
