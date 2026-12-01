"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");

// Observe the native Worker transport without substituting either endpoint.
// Match replies to the Worker instance as well as the request ID.
function installProbe() {
  if (window !== window.top) return;
  const pending = new WeakMap(), jobs = [], inputs = [], renderer = [];
  const post = Worker.prototype.postMessage;
  let phase = null;
  Worker.prototype.postMessage = function (packet, ...options) {
    const operation = packet?.type === "run" ? packet.operation : packet?.gitGraph ? "git-graph" : null;
    if (operation) {
      const id = packet.id ?? operation;
      let requests = pending.get(this);
      if (!requests) {
        pending.set(this, requests = new Map());
        this.addEventListener("message", event => {
          if (!event.isTrusted) return;
          const reply = event.data;
          const job = requests.get(reply?.id ?? "git-graph");
          if (!job) return;
          const type = reply.type ?? (Object.hasOwn(reply, "result") ? "result" : null);
          job.replies.push({type, error:reply.error ?? null, at:performance.now()});
        });
      }
      const job = {id, operation, generation:packet.generation, documentId:packet.args?.docId,
        phase, at:performance.now(), replies:[]};
      requests.set(id, job);
      jobs.push(job);
    }
    return Reflect.apply(post, this, [packet, ...options]);
  };
  for (const type of ["input", "click", "pointermove", "keydown"]) {
    document.addEventListener(type, event => {
      if (phase && event.isTrusted) inputs.push({phase, type, at:event.timeStamp});
    }, true);
  }
  window.waffleWorkerProbe = {
    begin(name) { phase = name; performance.mark("waffle.start.worker-" + name); },
    end(name) { performance.mark("waffle.end.worker-" + name); phase = null; },
    hit(name, projectId) {
      if (projectId ? window.WaffleNavHost?.project()?.id === projectId : phase) renderer.push({phase, name, projectId});
    },
    jobs, inputs, renderer
  };
}

// Record private bulk functions throughout a project lifetime, including idle
// work outside marked input windows. These breakpoints bind when lazy scripts load.
async function rendererSourceProbes(cdp, file, names, projectId) {
  const lines = (await fs.readFile(path.resolve(__dirname, "../../../app", file), "utf8")).split("\n");
  const urlRegex = "/" + file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$";
  await cdp.send("Debugger.enable");
  for (const name of names) {
    const line = lines.findIndex(source => source.trimStart().startsWith("function " + name + "("));
    assert.ok(line >= 0, "Missing renderer source probe " + name);
    await cdp.send("Debugger.setBreakpointByUrl", {urlRegex, lineNumber:line + 1,
      condition:`(globalThis.waffleWorkerProbe.hit(${JSON.stringify(name)}, ${JSON.stringify(projectId)}), false)`});
  }
}

// Breakpoints are armed only in Chromium's page target. The same source can
// legitimately execute in the worker target. A false condition logs each call
// without pausing either execution context or replacing a frozen module API.
async function rendererProbes(cdp, names) {
  await cdp.send("Debugger.enable");
  for (const name of names) {
    const {result} = await cdp.send("Runtime.evaluate", {expression:name, objectGroup:"waffle-worker-probe"});
    assert.equal(result.type, "function", "Missing renderer fallback probe " + name);
    await cdp.send("Debugger.setBreakpointOnFunctionCall", {objectId:result.objectId,
      condition:`(globalThis.waffleWorkerProbe.hit(${JSON.stringify(name)}), false)`});
  }
}

async function completed(page, name, operations) {
  await page.waitForFunction(({name, operations}) => operations.every(operation =>
    waffleWorkerProbe.jobs.some(job => job.phase === name && job.operation === operation &&
      job.replies.some(reply => !reply.error && ["result", "done"].includes(reply.type)))), {name, operations});
}

async function observed(page, name, {operations, input}, action) {
  await page.evaluate(name => waffleWorkerProbe.begin(name), name);
  try {
    await action();
    await completed(page, name, operations);
    const proof = await page.evaluate(name => ({
      jobs:waffleWorkerProbe.jobs.filter(job => job.phase === name),
      inputs:waffleWorkerProbe.inputs.filter(event => event.phase === name),
      renderer:waffleWorkerProbe.renderer.filter(call => call.phase === name)
    }), name);
    if (input) assert.ok(proof.inputs.some(event => event.type === input), name + " did not use trusted " + input);
    assert.deepEqual(proof.renderer, [], name + " invoked a renderer search or graph engine");
    for (const operation of operations) console.log(name, operation, proof.jobs.filter(job => job.operation === operation).length, "request(s)");
    return proof;
  } catch (error) {
    const evidence = await page.evaluate(name => ({
      jobs:waffleWorkerProbe.jobs.filter(job => job.phase === name),
      renderer:waffleWorkerProbe.renderer.filter(call => call.phase === name)
    }), name);
    throw new Error(name + ": " + error.message + "\nWorker evidence: " + JSON.stringify(evidence), {cause:error});
  } finally {
    await page.evaluate(name => waffleWorkerProbe.end(name), name);
  }
}

module.exports = {installProbe, rendererProbes, rendererSourceProbes, observed};
