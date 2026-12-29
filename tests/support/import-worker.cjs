"use strict";

// Browser transport for portable JS tests. The worker entry gets its own JS realm and
// receives only messages, even under the JSC test shim. tests/workers/import-worker.cjs separately
// exercises real OS workers and structured-clone/transfer semantics.
const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
let workerCount = 0n;
module.exports = function installImportWorker({client = false, configureWorker} = {}) {
  const keys = ["Worker", "WaffleWorkerPool", "location"];
  if (client) keys.push("WaffleLazy");
  const originals = new Map(keys.map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  const app = path.resolve(__dirname, "../../app");
  const worker = path.join(app, "packages/translator-worker/import-worker.js");
  globalThis.location ||= {href: "http://localhost/index.html"};   // served: the worker is its own file
  globalThis.Worker = class Worker {
    constructor() {
      // Browser workers have Web Crypto. The JSC fixture gives each simulated
      // worker a disjoint counter range in the absence of that API.
      const __waffleUUIDSeed = (++workerCount << 48n).toString(16).padStart(20, "0");
      const scope = vm.createContext({ArrayBuffer, Uint8Array, DataView, TextEncoder, TextDecoder, atob, btoa, crypto:globalThis.crypto, __waffleUUIDSeed});
      this.scope = scope;
      scope.self = scope;
      scope.postMessage = data => { if (!this.stopped) this.onmessage?.({data}); };
      scope.importScripts = (...names) => {
        for (const name of names) load(path.resolve(path.dirname(worker), name));
      };
      const load = file => vm.runInContext(fs.readFileSync(file, "utf8"), scope, {filename: file});
      configureWorker?.(scope);
      Promise.resolve().then(() => load(worker)).catch(error => this.onerror?.(error));
    }
    postMessage(data) { Promise.resolve().then(() => { if (!this.stopped) this.scope.onmessage({data}); }); }
    terminate() { this.stopped = true; }
  };
  // The page's side: the client's requests are jobs.
  const page = name => require(require("./app-source-paths.cjs").appFile(name + ".js"));
  globalThis.WaffleDiagnostics ||= {performance: null};
  globalThis.WaffleWorkerPool = {...globalThis.WaffleWorkerPool, script: () => new globalThis.Worker()};
  for (const name of ["jobs", "job-host"]) page(name);
  if (client) {
    for (const name of ["translator-table", "translator-registry", "import-worker-client", "translator-jobs"]) page(name);
    globalThis.WaffleNavHost ||= {afterWorkspaceGesture: copy => copy()};   // the editor: an export's design is copied between two drags
    if (!globalThis.Waffle) page("model");
    if (!globalThis.WaffleSchAppearance) page("sch-appearance");   // index.html loads both
    const lazy = globalThis.WaffleLazy;
    globalThis.WaffleLazy = {...lazy, async need(name) {
      if (name === "WaffleTranslatorClient") return globalThis.WaffleTranslatorClient;
      if (name === "WaffleFabProfiles") { if (!globalThis[name]) ["rules", "fab-presets", "jlcpcb", "fab-profiles"].forEach(page); return globalThis[name]; }
      if (name === "WafflePartModels") { if (!globalThis[name]) ["part-models", "part-files"].forEach(page); return globalThis[name]; }
      if (lazy?.need) return lazy.need(name);
      throw Error("No loader for " + name);
    }};
  }
  return () => {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  };
};
