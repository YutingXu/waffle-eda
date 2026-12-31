"use strict";
const path = require("node:path");
const {Worker} = require("node:worker_threads");
const {appFile} = require("./app-source-paths.cjs");
const threads = new Map(); // thread -> the operations it has not answered yet, by request

// LinkeDOM has no browser Workers. Run the same packaged entry with real messages and transfers.
module.exports = function installFolderWorker() {
  const pool = globalThis.WaffleWorkerPool, live = new Set();
  globalThis.WaffleWorkerPool = {...pool, script(name) {
    if (name !== "shell/loader-workers/folder-project-worker.js") return pool.script(name);
    const thread = new Worker(require.resolve("../workers/import-worker.cjs"),{workerData:{folder:path.dirname(appFile("folder-project-worker.js")),source:'importScripts("folder-project-worker.js");'}});
    live.add(thread);
    const jobs = new Map();
    threads.set(thread, jobs);
    thread.on("exit", () => threads.delete(thread));
    const worker = {postMessage:(message,transfers)=>{
      if (message.op) { jobs.set(message.requestId, message.op); thread.ref(); }
      thread.postMessage(message,transfers);
    },terminate:()=>{live.delete(thread);return thread.terminate();}};
    thread.on("message",data=>{
      if (typeof data.ok === "boolean") jobs.delete(data.requestId);
      worker.onmessage?.({data});
      if (!jobs.size) thread.unref();
    });
    thread.unref();
    thread.on("error",error=>worker.onerror?.(error));
    return worker;
  }};
  return async () => {
    globalThis.WaffleWorkerPool = pool;
    await Promise.all([...live].map(thread=>thread.terminate()));
  };
};
// What the workers still owe an answer to: for a suite that waited too long.
module.exports.unanswered = () => [...threads.values()].flatMap(jobs => [...jobs.values()]);
