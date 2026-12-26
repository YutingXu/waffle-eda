"use strict";
// The page's translator (import-worker-client.js) and its STEP work (step-jobs.js) on real threads, with the app's own
// worker sources. A worker is lost at each message of each operation, before and after the work of it: once, and the
// result is the same; twice, and the caller hears it in the user's words. Then: silence, no start, and a cancel.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), {deflateSync} = require("node:zlib");
const threads = require("../support/worker-threads.cjs"), {appFile} = require("../support/app-source-paths.cjs");
globalThis.WaffleDiagnostics = {performance: null};
globalThis.WaffleLazy = {need: async () => {}}; // all is loaded
for (const name of ["model", "parts", "sch-objects", "hierarchy", "source-file", "altium-ids", "altium-rules", "pcb-pours", "pcb-import", "sch-import", "io", "stackup", "board-shape", "rigid-flex", "erc", "netlist",
  "translator-table", "translator-registry", "sch-appearance", "fab-outputs", "step-export", "step-import", "worker-pool", "jobs", "job-host", "import-worker-client", "translator-jobs", "step-jobs"]) require(appFile(name + ".js"));
let blocked = false, tried = 0, faults = [];
const page = threads.install({refuse: () => blocked && ++tried, prepare: text => text + "\n" + (faults.shift() || "")});
// The page's long waits are held here and end when the test says so: idle workers and silence.
const held = new Map(), {setTimeout: wait, clearTimeout: stop} = globalThis;
globalThis.setTimeout = (fn, ms, ...rest) => {
  if (!(ms >= 10000) || ms === 11000 || ms === 30000 && !rest.length) return wait(fn, ms, ...rest); // a start, and an object URL
  const key = {}; held.set(key, {ms, end: () => { held.delete(key); fn(...rest); }}); return key;
};
globalThis.clearTimeout = key => { if (!held.delete(key)) stop(key); };
const waits = () => [...held.values()].map(t => t.ms), endWaits = () => { for (const t of [...held.values()]) t.end(); };
const A = Waffle, C = WaffleTranslatorClient, I = WaffleSTEPImport, J = WaffleSTEPJobs, T = WaffleTrace;

const fixture = name => fs.readFileSync(path.join(__dirname, "../fixtures", name)), tray = fixture("mcad/tray.step").toString("utf8");
const text = "|RECORD=Board|VX0=0mil|VY0=0mil|VX1=100mil|VY1=0mil|VX2=100mil|VY2=100mil\n|RECORD=Net|ID=0|NAME=CLK\n|RECORD=Track|NET=0|LAYER=TOP|X1=0mil|X2=100mil|Y1=0mil|Y2=100mil|WIDTH=10mil";
const altium = {name: "one.PcbDoc", bytes: new TextEncoder().encode(text)}, kicad = ["demo.kicad_pro", "demo.kicad_pcb"].map(name => ({name, bytes: fixture("import/" + name)}));
const example = WaffleParts.example(), measure = ({documents, library}) => [documents.map(d => [d.kind, d.items.length]), library.length];
let fresh = 0; // a model of this text was not read before
const model = () => tray + "\n/* " + ++fresh + " */", shape = r => r.error || r.parts.map(p => [p.positions.length, p.indices.length]);
const boards = (() => {
  const p = A.project("Bodies"), b = p.documents.find(d => d.kind === "pcb");
  b.outline = [[0, 0], [60, 0], [60, 30], [0, 30]];
  for (const n of [1, 2]) {
    p.library.push({id: "tray" + n, name: "Tray" + n, prefix: "U", symbol: {pins: [], shapes: []}, footprint: {name: "Tray", shapes: [], pads: [], model3d: {zlib: deflateSync(tray + "\n/* part " + n + " */").toString("base64"), model: {}, offset: [0, 0, 0], rotation: [0, 0, 0]}}});
    b.items.push({id: "u" + n, kind: "part", def: "tray" + n, ref: "U" + n, x: 25 * n, y: 15, angle: 0, layer: "Top", pinNets: {}});
  }
  return {p, b};
})();
// messages: how many its worker gets and posts, its progress too. name: as the user reads it. silent: the ms it may say nothing. kept: the ms its worker is kept. soft: a loss is a result with an error.
const CLIENTS = [
  {id: "translator: format", messages: 2, name: "import", silent: 120000, kept: 30000, run: signal => C.detect("one.PcbDoc", altium.bytes, {signal})},
  {id: "translator: one file", messages: 2, name: "import", silent: 120000, kept: 30000, run: async () => measure(await C.read(altium.name, altium.bytes))},
  {id: "translator: files", messages: 5, name: "import", silent: 120000, kept: 30000, run: async signal => measure((await C.readSet(kicad, {signal}))[1])},
  {id: "translator: import", messages: 5, name: "import", silent: 120000, kept: 30000, run: async signal => { const r = await C.import(kicad, {translator: "kicad", signal}); return [measure(r.model), r.report.kinds.map(k => [k.kind, k.kept, k.dropped])]; }},
  {id: "translator: export", messages: 2, name: "export", silent: 120000, kept: 30000, run: async signal => (await C.export("netlist-csv", example, {source: "schematic", signal})).files.map(f => f.text)},
  {id: "STEP model", messages: 3, name: "STEP reader", silent: 20000, kept: 10000, soft: true, run: async () => shape(await J.load(model()))},
  {id: "3D bodies", messages: 5, name: "STEP reader", silent: 20000, kept: 10000, soft: true, run: async signal => { const got = []; await J.readAssets([1, 2, 3].map(() => ({stepText: model()})), {signal}, (a, r) => got.push(shape(r))); return got; }},
  {id: "STEP export", messages: 4, name: "STEP export", silent: 90000, kept: 0, run: async signal => (await J.build(boards.p, boards.b, {deterministic: true}, signal)).data}
];
const TWICE = "stopped: its background worker stopped twice. Nothing was changed. Try again.";
// Stops the worker at its n-th message, those that it gets and those that it posts in turn; a post is after its work.
const loss = n => `{let left = ${n}; const step = () => { if (!left--) { self.stopThread(); for (;;); } }, work = self.onmessage, post = self.postMessage;
  self.onmessage = e => { step(); return work(e); }; self.postMessage = (...m) => { step(); post(...m); };}`;
const HANG = "self.onmessage = () => {};";
const quiet = async label => {
  for (let i = 0; i < 40 && held.size > 1; i++) await new Promise(give => wait(give, 5));
  endWaits(); assert.equal(page.alive(), 0, label + ": no worker left"); assert.deepEqual(T.openSpans(), [], label + ": no job left"); faults = [];
};
const ending = promise => promise.then(value => ({value}), error => ({error: error.message, cancelled: error.name === "AbortError"}));
const asked = async test => { for (let i = 0; i < 2000 && !test(); i++) await new Promise(give => wait(give, 5)); assert.ok(test(), "the worker was asked"); };
const starts = from => page.started.length - from;

require("../support/async-suite.cjs")(async () => {
  for (const c of CLIENTS) {
    let from = page.started.length;
    const good = await c.run();
    assert.equal(starts(from), 1);
    assert.deepEqual(waits(), c.kept ? [c.kept] : [], c.id + ": how long its worker is kept");
    await quiet(c.id);
    let n = 0;
    for (;; n++) {
      // Lost once: another worker does it, and nothing shows.
      from = page.started.length; faults = [loss(n)];
      const once = await ending(c.run()), lost = starts(from) - 1;
      assert.deepEqual(once, {value: good}, c.id + ", lost once at message " + n);
      await quiet(c.id);
      if (!lost) break; // it has no such message
      assert.equal(lost, 1);
      // Lost twice: the caller hears it, and the next request is answered.
      from = page.started.length; faults = [loss(n), loss(n)];
      const twice = await ending(c.run()), says = "The " + c.name + " " + TWICE;
      if (c.id === "3D bodies") {
        // Each body is given once, in order; the one that a worker was lost on is the only one that is missing.
        assert.equal(twice.value.length, 3); assert.ok(twice.value.filter(r => r === says).length <= 1, twice.value.join());
        assert.equal(twice.value.indexOf(says), n < 4 ? Math.max(0, n - 1) : -1, c.id + ", lost twice at message " + n);
      } else if (c.soft) assert.equal(twice.value, n < 2 ? says : twice.value, c.id + ", lost twice at message " + n);
      else assert.deepEqual(twice, {error: says, cancelled: false}, c.id + ", lost twice at message " + n);
      await quiet(c.id);
    }
    assert.equal(n, c.messages, c.id + ": messages");
    assert.deepEqual(await c.run(), good, c.id + ": the next request"); await quiet(c.id);

    // Silent: not asked again, and its worker is stopped.
    from = page.started.length; faults = [HANG];
    const silent = ending(c.run()), over = "The " + c.name + " stopped: its background worker gave no answer for " + c.silent / 1000 + " seconds. Nothing was changed. Try again.";
    await asked(() => waits().includes(c.silent));
    endWaits();
    if (c.id === "3D bodies") assert.deepEqual((await silent).value.map(r => r === over), [true, false, false], "only the body that it was silent on");
    else assert.deepEqual(await silent, c.soft ? {value: over} : {error: over, cancelled: false});
    assert.equal(starts(from), c.id === "3D bodies" ? 2 : 1, c.id + ": silence is not asked again");
    await quiet(c.id);

    // No worker starts.
    from = page.started.length; blocked = true; tried = 0;
    const none = "The " + c.name + " could not start its background worker. Reopen Waffle and try again.";
    assert.deepEqual(await ending(c.run()), c.id === "3D bodies" ? {value: [none, none, none]} : c.soft ? {value: none} : {error: none, cancelled: false});
    blocked = false; assert.equal(starts(from), 0); assert.equal(tried, c.id.startsWith("STEP") || c.soft ? 2 : 4, c.id + ": each way there is, twice, and not again for each body"); await quiet(c.id);
    assert.deepEqual(await c.run(), good, c.id + ": it starts again"); await quiet(c.id);
  }

  // A model that a worker was lost on is not remembered as unreadable.
  const lost = model();
  faults = [loss(0), loss(0)];
  assert.match((await J.load(lost)).error, /stopped twice/); assert.equal(I.cached(lost), null);
  assert.equal((await J.load(lost)).error, undefined); await quiet("a model read again");
  // A worker that answered with an error is not kept for the next request.
  await assert.rejects(C.read("bad.PcbDoc", new Uint8Array([0])), /header/);
  assert.deepEqual([page.alive(), waits()], [0, []]);

  // A cancel ends its own job alone: beside one of another kind, and beside those that wait for the same worker.
  for (const c of CLIENTS.filter(c => c.run.length)) {
    const other = c.name === "STEP export" ? CLIENTS[4] : CLIENTS[7], good = await other.run(), stopped = new AbortController(), from = page.started.length;
    await quiet(c.id);
    faults = [HANG];
    const cancelled = ending(c.run(stopped.signal));
    await asked(() => page.started[from]?.asked.length);
    const beside = other.run(), next = c.run(), mine = page.started[from];
    await asked(() => starts(from) === 2);
    stopped.abort();
    const {error, cancelled: said} = await cancelled;
    assert.ok(said, c.id); assert.match(error, /cancelled/);
    assert.equal(mine.alive, false, c.id + ": the cancelled work stops at once");
    assert.deepEqual(await beside, good, c.id + ": the job beside it"); await next;
    assert.equal(starts(from), 3, c.id + ": the job beside it kept its worker, the next one has its own");
    await quiet(c.id);
    // Cancelled while it waits its turn: the one before it goes on.
    const wait = new AbortController(), before = c.run(), queued = ending(c.run(wait.signal));
    await asked(() => page.alive() === 1); wait.abort();
    assert.ok((await queued).cancelled); await before;
    assert.equal(starts(from), 4); await quiet(c.id);
    const never = new AbortController(); never.abort();
    assert.ok((await ending(c.run(never.signal))).cancelled); assert.equal(starts(from), 4, c.id + ": cancelled before it began");
  }
  await Promise.all(page.started.map(w => w.ended)); page.restore();
  console.log("PASS worker clients: " + CLIENTS.length + " kinds of request, " + page.started.length + " workers");
});
