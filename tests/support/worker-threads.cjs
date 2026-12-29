"use strict";
// The page's Worker, Blob and object URLs over Node's worker threads, so that a suite runs the app's own worker
// starts (WaffleWorkerPool.blobWorker and script) and worker sources on real threads.
//   install({refuse, prepare}) -> {started: [Worker], alive(), restore()}   refuse(text) true: that start throws, as a blocked
//   page's does. prepare(text) -> the text to run instead
const fs = require("node:fs"), path = require("node:path"), {Worker: Thread} = require("node:worker_threads"), {pathToFileURL} = require("node:url");
const app = path.join(__dirname, "../../app/");
const SCOPE = `"use strict";
const {parentPort, workerData} = require("node:worker_threads"), vm = require("node:vm"), {readFileSync} = require("node:fs");
globalThis.self = globalThis; globalThis.require = undefined; self.onmessage = null;
self.postMessage = (message, transfer) => parentPort.postMessage(message, transfer);
self.importScripts = (...urls) => { for (const url of urls) vm.runInThisContext(readFileSync(new URL(url), "utf8"), {filename: String(url)}); };
self.stopThread = () => process.exit(3);
parentPort.on("message", data => self.onmessage?.({data}));
vm.runInThisContext(workerData, {filename: "worker"});`;

function install({refuse = () => false, prepare = text => text} = {}) {
  const saved = Object.fromEntries(["Worker", "Blob", "document"].map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  const {createObjectURL, revokeObjectURL} = URL, texts = new Map(), started = [];
  let blobs = 0;
  globalThis.document = {baseURI: pathToFileURL(app).href};
  globalThis.Blob = class { constructor(parts) { this.text = parts.join(""); } };
  URL.createObjectURL = blob => { const url = "blob:test/" + ++blobs; texts.set(url, blob.text); return url; };
  URL.revokeObjectURL = url => { texts.delete(url); };
  globalThis.Worker = class {
    constructor(url) {
      this.source = texts.get(String(url)) ?? "importScripts(" + JSON.stringify(String(url)) + ")";
      if (refuse(this.source)) throw Error("Workers are blocked.");
      this.alive = true; this.asked = [];
      this.thread = new Thread(SCOPE, {eval: true, workerData: prepare(this.source)});
      this.thread.on("message", data => this.onmessage?.({data}));
      this.thread.on("error", error => { this.alive = false; this.onerror?.({message: error.message}); });
      this.thread.on("exit", code => { if (this.alive && code) this.onerror?.({message: "exit " + code}); this.alive = false; });
      started.push(this);
    }
    postMessage(message, transfer) { this.thread.postMessage(message, transfer); this.asked.push(message); }
    terminate() { this.alive = false; this.ended = this.thread.terminate(); }
  };
  return {started, alive: () => started.filter(w => w.alive).length, restore() {
    for (const [name, was] of Object.entries(saved)) if (was) Object.defineProperty(globalThis, name, was); else delete globalThis[name];
    Object.assign(URL, {createObjectURL, revokeObjectURL});
  }};
}
module.exports = {install};
