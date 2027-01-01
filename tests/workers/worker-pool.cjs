"use strict";
// A lower power cap must also constrain workers that were already warm. Cancelling one job
// does not affect its neighbours, and a job whose worker is lost is sent again from its undetached task.
const {assert, withOwnTime} = require("../support/kernel-test.cjs");
const inbox = [], sources = [], revoked = [];
Object.defineProperty(globalThis, "navigator", {configurable:true, value:{hardwareConcurrency:8}});
globalThis.URL = {createObjectURL:blob => { sources.push(blob.text); return "blob:test-" + sources.length; }, revokeObjectURL(url) { revoked.push(url); }};
globalThis.Blob = class Blob { constructor(parts) { this.text = parts.join(""); } };
globalThis.Worker = class Worker {
  constructor(url) { this.url = url; }
  postMessage(packet) { inbox.push({worker:this, packet}); }
  terminate() { this.ended = true; }
};
require("../../app/shell/loader-workers/worker-pool.js");
require("../../app/shell/problems-diagnostics/diagnostics.js");
const W = WaffleWorkerPool;
const diagnostics = WaffleDiagnostics;
const performanceRow = (component, operation) =>
  diagnostics.performanceSnapshot().rows.find(r => r.component === component && r.operation === operation);
function answer({worker, packet} = inbox.shift()) {
  worker.onmessage({data:{id:packet.id, result:packet.task}});
}
require("../support/async-suite.cjs")(() => withOwnTime(async () => {
  const recording = diagnostics.startPerformance();
  const pool = W.create("test-private-pool", () => "", {size:4, local: task => task});
  const warm = Promise.all([1, 2, 3, 4].map(n => pool.run(n)));
  assert.equal(inbox.length, 4);
  while (inbox.length) answer();
  assert.deepEqual(await warm, [1, 2, 3, 4]);

  globalThis.WafflePower = {efficient: () => true};
globalThis.WaffleKernelHost?.provide?.("power", globalThis.WafflePower);
  const a = pool.run("cancel"), b = pool.run("keep"), c = pool.run("queued");
  assert.equal(inbox.length, 2, "idle workers above the cap must not be used");
  assert.deepEqual(
    [performanceRow("workers", "request").counts.queued, performanceRow("workers", "request").counts.started],
    [7, 6], "queued work is not yet dispatched");
  const stopped = a.then(() => false, error => error.cancelled);
  const {worker} = inbox.shift();
  a.cancel();
  assert.equal(worker.ended, true);
  assert.equal(await stopped, true);
  assert.equal(inbox.length, 2, "the one freed slot was replaced");
  while (inbox.length) answer();
  assert.equal(await b, "keep");
  assert.equal(await c, "queued");
  assert.deepEqual(performanceRow("workers", "request").counts,
    {queued:7,started:7,ready:6,visible:0,durable:0,completed:6,cancelled:1,failed:0});
  pool.close();

  // Where no worker starts, this thread does the work.
  const Started = globalThis.Worker;
  globalThis.Worker = class { constructor() { throw Error("blocked"); } };
  const fallback = W.create("fallback", () => "", {local: task => task});
  assert.equal(await fallback.run("transferred", [], undefined, "original"), "original");
  const scheduled = fallback.run("cancel local");
  scheduled.cancel();
  assert.equal(await scheduled.then(() => false, error => error.cancelled), true);
  assert.deepEqual(performanceRow("workers", "fallback").counts,
    {queued:2,started:1,ready:1,visible:0,durable:0,completed:1,cancelled:1,failed:0});
  fallback.close(); globalThis.Worker = Started;

  let version = "js";
  const dynamic = W.create("kernels", () => version, {size:2, local:x => x, sourceVersion:() => version});
  const earlier = dynamic.run("old work"), idle = dynamic.run("old idle"), [oldWorker, oldIdle] = inbox.splice(0);
  answer(oldIdle); await idle;
  const oldURL = oldWorker.worker.url;
  version = "simd128";
  const current = dynamic.run("new kernel"), [selected] = inbox.splice(0);
  assert.ok(oldIdle.worker.ended && !oldWorker.worker.ended, "idle JS retires; a running JS job keeps its worker");
  assert.ok(!revoked.includes(oldURL) && selected.worker.url !== oldURL && sources.at(-1) === version);
  assert.equal(dynamic.started, 2, "new and old kernels share the cap");
  const beforeWaiting = performanceRow("workers", "request").counts;
  const waiting = dynamic.run("cancel queued"); waiting.cancel();
  assert.equal(await waiting.then(() => false, e => e.cancelled), true);
  const afterWaiting = performanceRow("workers", "request").counts;
  assert.equal(afterWaiting.queued, beforeWaiting.queued + 1);
  assert.equal(afterWaiting.cancelled, beforeWaiting.cancelled + 1);
  assert.equal(afterWaiting.started, beforeWaiting.started, "cancelling in the queue never starts work");
  answer(oldWorker); assert.equal(await earlier, "old work");
  assert.ok(oldWorker.worker.ended && revoked.includes(oldURL), "the old source is reclaimed when its last worker finishes");
  answer(selected); await current;
  version = "simd256"; globalThis.Worker = class { constructor() { throw Error("blocked"); } };
  assert.equal(await dynamic.run("no worker"), "no worker", "an upgraded worker that does not start leaves the local solver");
  assert.equal(dynamic.available, false);
  version = "mvp"; globalThis.Worker = Started;
  assert.equal(dynamic.available, true, "a changed source can retry a previously failed worker");
  const retry = dynamic.run("baseline"); answer(); assert.equal(await retry, "baseline");
  assert.equal(sources.at(-1), "mvp");
  dynamic.close();

  // Watchdog: a worker silent past watchdogMs is terminated, its job rejects as hung (never rerun on
  // this thread), the next job gets a fresh worker, and the hang is logged and told once.
  delete globalThis.WafflePower;
globalThis.WaffleKernelHost?.provide?.("power", null);
  const told = [], logged = name => WaffleFaults.record().filter(row => row.service === name).map(({kind, attempt, outcome}) => [kind, attempt, outcome].join(" "));
  globalThis.WaffleNavHost = {info: m => told.push(m)};
  let localRuns = 0;
  const dog = W.create("hang-test", () => "", {size: 1, watchdogMs: 40, local: x => { localRuns++; return x; }});
  assert.equal(W.WATCHDOG_MS > 0, true, "pools have a watchdog by default");
  const stuck = dog.run("loop forever"), [hung] = inbox.splice(0);
  const prior = performanceRow("workers", "request").counts;
  const queuedBehind = dog.run("after the hang");
  const failure = await stuck.then(() => null, e => e);
  assert.equal(failure?.hung, true, "a silent worker's job rejects as hung");
  const expired = performanceRow("workers", "request").counts;
  assert.equal(expired.failed, prior.failed + 1);
  assert.equal(expired.ready, prior.ready, "the watchdog never received an answer");
  assert.equal(hung.worker.ended, true, "the hung worker is terminated");
  assert.equal(localRuns, 0, "a hung task is not rerun on the main thread");
  const [fresh] = inbox.splice(0);
  assert.ok(fresh && fresh.worker !== hung.worker, "the queued job starts on a fresh worker");
  answer(fresh); assert.equal(await queuedBehind, "after the hang");
  // Progress messages keep a long job alive.
  const slow = dog.run("slow but alive"), [busy] = inbox.splice(0);
  for (let i = 0; i < 4; i++) { await new Promise(r => setTimeout(r, 25)); busy.worker.onmessage({data: {id: busy.packet.id, progress: i}}); }
  answer(busy); assert.equal(await slow, "slow but alive", "progress re-arms the watchdog");
  const second = dog.run("hang again"); inbox.splice(0);
  assert.equal((await second.then(() => null, e => e))?.hung, true);
  assert.deepEqual(logged("hang-test"), ["silent 1 failed", "silent 1 failed"], "each hang is logged with the pool name only");
  assert.equal(told.length, 1, "the status bar tells a repeated hang once");
  // A crash (error or unreadable message) is logged, and the job is sent again.
  const crash = dog.run("crash"), [crashed] = inbox.splice(0);
  crashed.worker.onmessageerror({preventDefault() {}});
  answer(); assert.equal(await crash, "crash");
  assert.equal(told.length, 2); assert.equal(told[1], "A background task (hang-test) stopped. Waffle restarted it; the editor kept running.");
  assert.equal(logged("hang-test").at(-1), "crash 1 restarted");
  dog.close();
  // A crashed job is sent again, from its original, to a fresh worker;
  // a second crash rejects it (error.crashed). The local solver never runs it.
  let pourLocal = 0;
  const pours = W.create("pour-solve-2", () => "", {size: 1, local: x => { pourLocal++; return x; }});
  const okFirst = pours.run("first"); answer(); assert.equal(await okFirst, "first");
  const once = pours.run("packed", [], undefined, "unpacked"), [c1] = inbox.splice(0);
  c1.worker.onerror({preventDefault() {}});
  const [r1] = inbox.splice(0);
  assert.ok(r1 && r1.worker !== c1.worker && r1.packet.task === "unpacked", "retried in a fresh worker from the original task");
  answer(r1); assert.equal(await once, "unpacked");
  const twice = pours.run("crash twice"), [c2] = inbox.splice(0);
  c2.worker.onerror({preventDefault() {}});
  const [c3] = inbox.splice(0); c3.worker.onerror({preventDefault() {}});
  assert.equal((await twice.then(() => null, e => e))?.crashed, true, "a second crash rejects the job");
  assert.deepEqual(logged("pour-solve-2"), ["crash 1 restarted", "crash 1 restarted", "crash 2 failed"]);
  assert.deepEqual(performanceRow("pours", "retry").counts,
    {queued:0,started:2,ready:1,visible:0,durable:0,completed:1,cancelled:0,failed:1});
  assert.equal(pourLocal, 0, "a crashed pour solve never runs on this thread");
  assert.equal(pours.available, true, "the pool keeps running other jobs");
  const after = pours.run("after"); answer(); assert.equal(await after, "after");
  const beforeError = ["request","compute"].map(op => performanceRow("pours",op).counts);
  const refused = pours.run("invalid task"), [reply] = inbox.splice(0);
  reply.worker.onmessage({data:{id:reply.packet.id,error:"invalid task"}});
  await assert.rejects(refused,/invalid task/);
  ["request","compute"].forEach((op,i) => {
    const counts = performanceRow("pours",op).counts;
    assert.equal(counts.failed,beforeError[i].failed+1);
    assert.equal(counts.ready,beforeError[i].ready,"an error reply never made a result ready");
  });
  pours.close();
  // Two crashes before any job ever finished: workers do not run here; later jobs go to local.
  const never = W.create("pour-never", () => "", {size: 1, local: x => { pourLocal++; return "local " + x; }});
  const n1 = never.run("x"); inbox.splice(0)[0].worker.onerror({preventDefault() {}}); inbox.splice(0)[0].worker.onerror({preventDefault() {}});
  assert.equal((await n1.then(() => null, e => e))?.crashed, true);
  assert.equal(await never.run("y"), "local y", "with no working worker, local runs (polygon-pour: in idle time with a budget)");
  never.close();
  // A function original (a task whose buffers were transferred) is built only when needed:
  // for the crash retry, or for the local fallback.
  let built = 0;
  const lazyPool = W.create("pour-lazy", () => "", {size: 1, local: x => x});
  const lazy = lazyPool.run("moved", [], undefined, () => { built++; return "rebuilt"; }), [c4] = inbox.splice(0);
  assert.equal(built, 0, "not built while the first post runs");
  c4.worker.onerror({preventDefault() {}});
  const [r4] = inbox.splice(0);
  assert.ok(r4 && r4.packet.task === "rebuilt" && built === 1, "the retry sends the rebuilt original");
  answer(r4); assert.equal(await lazy, "rebuilt");
  lazyPool.close();
  const lazyLocal = W.create("lazy-local", () => "", {local: x => x});
  globalThis.Worker = class { constructor() { throw Error("blocked"); } };
  assert.equal(await lazyLocal.run("transferred", [], undefined, () => "rebuilt locally"), "rebuilt locally", "the local fallback builds the original");
  const lost = W.create("no-second", () => "", {size: 1, local: x => x});
  globalThis.Worker = Started; const n2 = lost.run("x"), [only] = inbox.splice(0);
  globalThis.Worker = class { constructor() { throw Error("blocked"); } }; only.worker.onerror({preventDefault() {}});
  assert.equal((await n2.then(() => null, e => e))?.crashed, true); assert.deepEqual(logged("no-second"), ["crash 1 restarted", "start 2 failed"]);
  lost.close();
  globalThis.Worker = Started;
  lazyLocal.close();
  // In the trace an attempt stands under its own request, also when it begins in the work of another.
  const shared = W.create("shared", () => "", {size: 1, local: x => x}), {performance: perf} = diagnostics, asked = [];
  const under = () => { const spans = WaffleTrace.spans(), up = s => spans.find(o => o.id === s.parent); return spans.filter(s => ["compute", "retry"].includes(s.type)).slice(-2).map(s => [s.type, up(s)?.type, up(up(s))?.name]); };
  perf.begin("editor", "edit", "first").run(() => { for (const n of [1, 2]) asked.push(shared.run(n)); });
  asked[0].catch(() => {});
  perf.begin("editor", "edit", "second").run(() => asked[0].cancel());
  assert.deepEqual(under(), [["compute", "request", "first"], ["compute", "request", "first"]]);
  inbox.splice(0).at(-1).worker.onerror({preventDefault() {}}); answer();
  assert.equal(await asked[1], 2); assert.deepEqual(under(), [["compute", "request", "first"], ["retry", "request", "first"]]);
  shared.close();
  const excerpt = JSON.stringify(diagnostics.performanceSnapshot({shareable:true}));
  assert.ok(!excerpt.includes("test-private-pool") && !excerpt.includes("pour-solve-2") && !excerpt.includes("packed"));
  recording.stop();
  delete globalThis.WaffleDiagnostics;

  // Real solver entry: blob construction rejects, the file worker is the fallback, cancel
  // rejects, and the object URL stays until 30000 ms. A successful sibling releases too.
  const fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
  const saved = {Worker: globalThis.Worker, Blob: globalThis.Blob, URL: globalThis.URL, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout, document: globalThis.document, land: globalThis.WaffleLandContours};
  const pending = [], created = [], live = new Set(), launched = [];
  let timerId = 1;
  function resetLifetime() { pending.length = 0; created.length = 0; live.clear(); launched.length = 0; }
  function flush(ms) {
    for (const timer of pending.filter(item => item.ms === ms)) { pending.splice(pending.indexOf(timer), 1); timer.fn(); }
  }
  try {
    function URL(input, base) {
      if (!base || input.includes("://")) { this.href = input; return; }
      let folder = base.slice(0, base.lastIndexOf("/") + 1);
      while (input.startsWith("../") || input.startsWith("./")) {
        if (input.startsWith("../")) {
          folder = folder.slice(0, folder.lastIndexOf("/", folder.length - 2) + 1);
          input = input.slice(3);
        } else {
          input = input.slice(2);
        }
      }
      this.href = folder + (input === "." ? "" : input);
    }
    URL.createObjectURL = blob => { const url = "blob:solver/" + (created.length + 1); created.push({url, type: blob.type, text: blob.text}); live.add(url); return url; };
    URL.revokeObjectURL = url => { live.delete(url); };
    globalThis.URL = URL;
    globalThis.Blob = class Blob { constructor(parts, options) { this.text = parts.map(String).join(""); this.type = options && options.type; } };
    globalThis.setTimeout = (fn, ms) => { const id = timerId++; pending.push({id, fn, ms: Number(ms)}); return id; };
    globalThis.clearTimeout = id => { const index = pending.findIndex(item => item.id === id); if (index >= 0) pending.splice(index, 1); };
    globalThis.document = {baseURI: "https://synthetic.invalid/app/index.html", currentScript: {src: ""}};
    if (!globalThis.WaffleLandContours) globalThis.WaffleLandContours = {outline() { return []; }};
    const installWorker = failBlob => { globalThis.Worker = class Worker {
      constructor(url) { this.url = String(url); this.terminated = false; if (failBlob && this.url.startsWith("blob:")) throw new Error("worker construction rejected"); launched.push(this); }
      postMessage() {}
      terminate() { this.terminated = true; }
    }; };
    function bootSolver(url, source, error) {
      const messages = [], scope = vm.createContext({postMessage: message => messages.push(message)});
      scope.self = scope;
      if (source) vm.runInContext(source, scope);
      else {
        const entry = path.join(__dirname, "../../app", url.replace("https://synthetic.invalid/app/", ""));
        const read = filename => vm.runInContext(fs.readFileSync(filename, "utf8"), scope);
        scope.importScripts = (...names) => names.forEach(name => read(path.resolve(path.dirname(entry), name)));
        read(entry);
      }
      assert.equal(messages.shift()?.type, "ready", url + " boots without CommonJS");
      scope.onmessage({data: {type: "solve", id: 7, work: error === "No copper layers." ? "pdn.solve" : "thermal.solve", job: {layers: []}}});
      assert.deepEqual(messages.map(message => [message.type, message.id, message.message]), [["error", 7, error]]);
    }
    async function rejected(page, load, start, fileHref, error) {
      resetLifetime(); installWorker(true); globalThis.document.currentScript.src = page; load();
      const handle = start();
      const file = launched.at(-1);
      assert.equal(file.url, fileHref);
      assert.equal(created.length, 1); assert.equal(created[0].type, "text/javascript"); assert.equal(live.size, 1);
      if (error) bootSolver(file.url, null, error);
      if (handle.cancel) {
        const message = handle.promise.then(() => "", error => error.message);
        handle.cancel();
        assert.equal(await message, "Cancelled.");
        assert.equal(file.terminated, true);
      }
      assert.equal(live.size, 1, "rejection keeps the blob URL until its lifetime");
      flush(30000);
      assert.equal(live.size, 0, "the lifetime receipt releases the rejected blob URL");
    }
    // Classic-script evaluation with the editor's lazy prerequisites already loaded.
    const loaded = new Set();
    const load = file => {
      const filename = require.resolve(file);
      if (loaded.has(filename)) return;
      loaded.add(filename);
      vm.runInThisContext(fs.readFileSync(filename, "utf8"), {filename});
    };
    await rejected("https://synthetic.invalid/app/packages/impedance/field-solver.js", () => load("../../app/packages/impedance/field-solver.js"), () => WaffleFieldSolver.async({structure: "microstrip", w: .3, h: .2, er: 4.3}), "https://synthetic.invalid/app/packages/impedance/field-solver-worker.js");
    resetLifetime(); installWorker(false);
    resetLifetime(); installWorker(true);
    const blocked = W.script("packages/history-diff-merge/diff-worker.js");
    assert.equal(blocked.url, "https://synthetic.invalid/app/packages/history-diff-merge/diff-worker.js");
    assert.equal(live.size, 1); flush(30000); assert.equal(live.size, 0, "script() releases a rejected blob URL and uses the file");

    // packaged(): loads the worker source on demand, keeps it until every concurrent waiter has started, then releases it.
    const savedLazy = globalThis.WaffleLazy, savedLoc = globalThis.location, savedHost = globalThis.WaffleHost;
    try {
      const released = [];
      let needs = 0, finishNeed = null;
      globalThis.WaffleLazy = {
        need(name) { needs++; return new Promise((resolve, reject) => { finishNeed = {name, resolve, reject}; }); },
        release(name) { released.push(name); delete globalThis[name]; }
      };
      // Already loaded: synchronous worker, released immediately.
      resetLifetime(); installWorker(false);
      globalThis.WaffleTestSource = "BODY";
      const syncW = W.packaged("WaffleTestSource", () => "HEAD;");
      assert.equal(syncW, launched[0]);
      assert.deepEqual([needs, released, globalThis.WaffleTestSource, created[0].text], [0, ["WaffleTestSource"], undefined, "HEAD;BODY"]);

      // Two concurrent waiters share one load; release waits until both have started.
      resetLifetime(); released.length = 0; needs = 0;
      let shared = null;
      globalThis.WaffleLazy.need = name => {
        needs++;
        return shared ||= new Promise(resolve => { finishNeed = () => { globalThis[name] = "SRC"; shared = null; resolve("SRC"); }; });
      };
      const p1 = W.packaged("WaffleTestSource", () => "A:"), p2 = W.packaged("WaffleTestSource", () => "B:");
      assert.equal(released.length, 0, "not released before the load finishes");
      finishNeed();
      const [w1, w2] = await Promise.all([p1, p2]);
      assert.equal(w1, launched[0]); assert.equal(w2, launched[1]);
      assert.deepEqual(created.map(c => c.text), ["A:SRC", "B:SRC"]);
      assert.deepEqual([released, globalThis.WaffleTestSource], [["WaffleTestSource"], undefined], "released once after both waiters started");

      // Load failure and before() failure do not leak the waiter count.
      resetLifetime(); released.length = 0;
      globalThis.WaffleLazy.need = () => Promise.reject(Error("network down"));
      await assert.rejects(W.packaged("WaffleTestSource"), /network down/);
      globalThis.WaffleTestSource = "OK";
      assert.throws(() => W.packaged("WaffleTestSource", () => { throw Error("bad prefix"); }), /bad prefix/);
      assert.deepEqual([released, globalThis.WaffleTestSource], [["WaffleTestSource"], undefined], "a throwing prefix still releases");
      globalThis.WaffleLazy.need = async () => {};
      assert.equal(await W.packaged("WaffleMissingSource"), undefined, "missing source after load yields undefined");
      assert.equal(released.at(-1), "WaffleMissingSource");

      // start(): uses script() on https and in a desktop host (WaffleHost), and packaged() on file:// without WaffleHost.
      resetLifetime(); released.length = 0; needs = 0;
      globalThis.WaffleLazy.need = async name => { needs++; globalThis[name] = "PACKED"; };
      globalThis.location = {protocol: "https:", href: "https://synthetic.invalid/app/index.html"};
      delete globalThis.WaffleHost;
      const httpsW = W.start("packages/pcb-pours/live-pour-worker.js", "WaffleTestSource", () => "PRE;");
      assert.equal(httpsW, launched[0]); assert.equal(needs, 0);
      assert.match(created[0].text, /importScripts\("https:\/\/synthetic\.invalid\/app\/packages\/pcb-pours\/live-pour-worker\.js"\)/);

      resetLifetime(); globalThis.location = {protocol: "file:", href: "file:///app/index.html"};
      globalThis.document.baseURI = "file:///app/index.html";
      globalThis.WaffleHost = {platform: "macos"};
      const hostW = W.start("packages/pcb-pours/live-pour-worker.js", "WaffleTestSource", () => "PRE;");
      assert.equal(hostW, launched[0]); assert.equal(needs, 0, "a desktop host serves its worker files");
      assert.match(created[0].text, /importScripts\("file:\/\/\/app\/packages\/pcb-pours\/live-pour-worker\.js"\)/);

      resetLifetime(); delete globalThis.WaffleHost;
      const diskW = await W.start("packages/pcb-pours/live-pour-worker.js", "WaffleTestSource", () => "PRE;");
      assert.equal(diskW, launched[0]); assert.equal(needs, 1, "a file:// page without WaffleHost uses packaged source");
      assert.equal(created[0].text, "PRE;PACKED");
      assert.deepEqual(released, ["WaffleTestSource"]);

      // runs(): probes once with a minimal blob worker; failure flips canStart() and pool.available to false.
      const poolSrc = fs.readFileSync(path.join(__dirname, "../../app/shell/loader-workers/worker-pool.js"), "utf8");
      const freshPool = () => { new Function(poolSrc)(); return globalThis.WaffleWorkerPool; };
      try {
        // 1. Workers run: onmessage -> true, terminated, cached, late onerror ignored.
        resetLifetime(); installWorker(false);
        const pOk = freshPool();
        const r1 = pOk.runs();
        assert.equal(launched.length, 1); assert.equal(created[0].text, "postMessage(0)");
        launched[0].onmessage({data: 0});
        assert.equal(await r1, true);
        assert.deepEqual([launched[0].terminated, pOk.canStart()], [true, true]);
        launched[0].onerror?.({preventDefault() {}});
        assert.equal(pOk.canStart(), true, "a late error after success does not flip canStart");
        assert.equal(await pOk.runs(), true);
        assert.equal(launched.length, 1, "the probe result is cached");

        // 2. Policy refuses workers (onerror): -> false, terminated, canStart() and pool.available become false.
        resetLifetime(); installWorker(false);
        const pNo = freshPool();
        const localPool = pNo.create("csp-pool", () => "", {size: 1, local: x => "page:" + x});
        assert.equal(localPool.available, true);
        const r2 = pNo.runs();
        assert.equal(launched.length, 1);
        launched[0].onerror({preventDefault() {}});
        assert.equal(await r2, false);
        assert.deepEqual([launched[0].terminated, pNo.canStart(), localPool.available], [true, false, false]);
        // A pool created before runs() detected refusal now runs on the page.
        globalThis.setTimeout = saved.setTimeout; globalThis.clearTimeout = saved.clearTimeout;
        assert.equal(await localPool.run("job"), "page:job");
        localPool.close();

        // 3. No Worker global at all: -> false without constructing a worker.
        resetLifetime(); globalThis.Worker = undefined;
        const pNone = freshPool();
        assert.equal(await pNone.runs(), false);
        assert.deepEqual([launched.length, pNone.canStart()], [0, false]);
      } finally {
        globalThis.WaffleWorkerPool = W;
      }
    } finally {
      if (savedLazy === undefined) delete globalThis.WaffleLazy; else globalThis.WaffleLazy = savedLazy;
      if (savedLoc === undefined) delete globalThis.location; else globalThis.location = savedLoc;
      if (savedHost === undefined) delete globalThis.WaffleHost; else globalThis.WaffleHost = savedHost;
      delete globalThis.WaffleTestSource; delete globalThis.WaffleMissingSource;
    }
  } finally {
    globalThis.Worker = saved.Worker; globalThis.Blob = saved.Blob; globalThis.URL = saved.URL;
    globalThis.setTimeout = saved.setTimeout; globalThis.clearTimeout = saved.clearTimeout;
    if (saved.document === undefined) delete globalThis.document; else globalThis.document = saved.document;
    if (saved.land === undefined) delete globalThis.WaffleLandContours; else globalThis.WaffleLandContours = saved.land;
  }
  console.log("worker-pool: warm cap, kernel upgrade, cancellation, a second try, local fallback, hang watchdog, start, packaged and runs OK");
}));
