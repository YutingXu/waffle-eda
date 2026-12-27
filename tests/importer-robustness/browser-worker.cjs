"use strict";

// The text that the static browser app starts a worker with: for the translator it loads the
// worker's file, STEP's is generated first-party source. Input files are passed as messages.
const {parentPort, workerData} = require("node:worker_threads");
const {runInThisContext} = require("node:vm");
const path = require("node:path");
const assert = require("node:assert/strict");
const {snapshot, unchanged} = require("./prototypes.cjs");
const app = path.resolve(__dirname, "../../app");
const translator = workerData.includes("packages/translator-worker/import-worker.js");
globalThis.self = globalThis;
globalThis.onmessage = null;
globalThis.importScripts = (...names) => {
  for (const name of names) {
    const file = path.join(app, new URL(name).pathname);
    const mod = require(file);
    if (file === path.join(app, "shared/encoding-crypto/vendor/cfb.min.js")) globalThis.CFB = mod;
  }
};
globalThis.postMessage = msg => parentPort.postMessage(msg);
runInThisContext(workerData, {filename: "worker.js"});
assert.equal(typeof onmessage, "function", "the real worker installed its message handler");

parentPort.on("message", async data => {
  const before = snapshot(), replies = [];
  globalThis.postMessage = (msg, transfers) => replies.push([msg, transfers]);
  await onmessage({data}); // An escaping exception fails this worker and the case.
  unchanged(before);
  const terminal = replies.filter(([m]) => m.type !== "progress");
  assert.equal(terminal.length, 1, "one terminal worker response");
  const [reply] = terminal[0];
  assert.equal(reply.id, data.id);
  if (reply.type === "error") {
    assert.deepEqual(Object.keys(reply).sort(), ["id", "message", "type"]);
    assert.equal(typeof reply.message, "string");
    assert.ok(reply.message.trim());
  } else if (translator) {
    assert.equal(reply.type, "result");
    assert.ok(!reply.value?.fallback, "compiled-in readers were available");
  }
  for (const [msg, transfers] of replies) parentPort.postMessage(msg, transfers);
});
