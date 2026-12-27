"use strict";
// The page's translator (import-worker-client.js) and its STEP work (step-jobs.js) on real threads, with the app's own
// worker sources. A worker is lost at each message of each operation, before and after the work of it: once, and the
// result is the same; twice, and the caller hears it in the user's words. Then: silence, no start, and a cancel.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), {deflateSync} = require("node:zlib");
const threads = require("../support/worker-threads.cjs"), {appFile} = require("../support/app-source-paths.cjs");
globalThis.WaffleDiagnostics = {performance: null};
globalThis.WaffleNavHost = {afterWorkspaceGesture: copy => copy()};
globalThis.WaffleLazy = {need: async () => {}}; // all is loaded
for (const name of ["model", "parts", "sch-objects", "hierarchy", "source-file", "altium-ids", "altium-rules", "pcb-pours", "pcb-import", "sch-import", "sexpr", "io", "stackup", "board-shape", "rigid-flex", "erc", "netlist",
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

  // A model that a worker was lost on is asked for again, and one that it was silent on is not: each rebuild of a 3D view
  // asks. The page's own reads (ensure: clearance checks, an export) read neither, whether it came as a text or as a body.
  const packed = text => ({id: "m", file: "tray.step", zlib: deflateSync(text).toString("base64")}), folder = {ownerId: "o", model: {sha256: "f".repeat(64)}}, readModel = async () => new TextEncoder().encode(tray);
  for (const [how, get] of [["a text", text => J.load(text)], ["a body", text => J.loadAsset({stepText: text})], ["a packed body", text => J.loadAsset(packed(text))]]) {
    const lost = model();
    faults = [loss(0), loss(0)];
    assert.match((await get(lost)).error, /stopped twice/); assert.match(I.ensure(lost).error, /stopped twice/, how + ": not read on the page"); assert.equal(I.cached(lost), null);
    const read = await get(lost);
    assert.ok(read.parts.length && !read.error, how); assert.equal(I.ensure(lost), read, how + ": read by a worker since"); await quiet(how);
    const hung = model(), from = page.started.length; faults = [HANG];
    const first = get(hung); await asked(() => waits().includes(20000)); endWaits();
    const failed = await first; assert.match(failed.error, /gave no answer for 20 seconds/);
    assert.deepEqual([await get(hung), await get(hung), I.ensure(hung)], [failed, failed, failed]);
    assert.equal(starts(from), 1, how + ": a silent read is not tried again"); await quiet(how);
    for (let n = 0; n < 65; n++) I.remember("other " + n, read);
    assert.equal(I.ensure(hung), failed, how + ": nor on the page after many other models");
  }
  { // a body from a folder file: handed over, read again for a worker that was lost, and silence is remembered too
    let from = page.started.length, reads = 0; const read = options => J.loadAsset(folder, {readModel: async () => { reads++; return readModel(); }, ...options});
    faults = [loss(0)]; assert.equal((await read()).error, undefined); assert.deepEqual([reads, starts(from)], [2, 2]);
    assert.ok(page.started.slice(from).every(w => w.asked.every(m => m.job[0].bytes.byteLength === 0)), "the page holds no copy"); await quiet("a folder body");
    assert.equal((await read({readModel: async () => { throw Error("The file is missing."); }})).error, "The file is missing."); await quiet("a missing folder body");
    faults = [HANG]; const first = read(); await asked(() => waits().includes(20000)); endWaits(); assert.match((await first).error, /gave no answer/);
    from = page.started.length; assert.match((await read()).error, /gave no answer/); assert.equal(starts(from), 0); await quiet("a silent folder body");
  }
  { // macOS 13.0 to 13.2 has no DecompressionStream: the page unpacks a body, and says of a damaged one what is wrong
    const {DecompressionStream} = globalThis; delete globalThis.DecompressionStream;
    const text = model(), damaged = packed(tray); damaged.zlib = damaged.zlib.slice(0, -12) + "AAAAAAAAAAA=";
    assert.equal((await J.loadAsset(packed(text))).error, undefined);
    const {error} = await J.loadAsset(damaged); assert.equal(error, "The compressed data is truncated.");
    const p = A.clone(boards.p), b = p.documents.find(d => d.kind === "pcb"); Object.assign(p.library.find(d => d.id === "tray1").footprint.model3d, damaged);
    assert.deepEqual((await J.build(p, b, {deterministic: true})).notes, ["U1: the 3D model could not be read (" + error.slice(0, -1) + "). The part is left out."]);
    globalThis.DecompressionStream = DecompressionStream; await quiet("no DecompressionStream");
  }
  { // copper: the page loads what draws it before the model is made, and a cancel meanwhile asks no worker
    const {WaffleFabOutputs: F, WaffleGeometryReceipts: G} = globalThis, {need} = WaffleLazy, options = {deterministic: true, copper: true}; let asked = [];
    const absent = () => { delete globalThis.WaffleFabOutputs; globalThis.WaffleGeometryReceipts = {...G, requiresRuleQuery: () => true}; asked = []; };
    WaffleLazy.need = async names => { asked.push(names); if (names === "WaffleFabOutputs") globalThis.WaffleFabOutputs = F; else globalThis.WaffleGeometryReceipts = G; };
    absent(); const made = await J.build(boards.p, boards.b, options);
    assert.deepEqual(asked, ["WaffleFabOutputs", ["WaffleDesignQuery", "WaffleQueryExchange"]]); assert.equal(made.data, WaffleSTEP.build(boards.p, boards.b, options).data);
    absent(); const abort = new AbortController(), from = page.started.length, stopped = J.build(boards.p, boards.b, options, abort.signal); abort.abort();
    await assert.rejects(stopped, {name: "AbortError"}); assert.equal(starts(from), 0); assert.equal(asked.length, 2);
    WaffleLazy.need = need; await quiet("copper");
  }
  { // chosen files: handed over, and read again for a worker that was lost, all of them or none
    const files = () => kicad.map(({name, bytes}) => ({name, size: bytes.length, lastModified: 1, reads: 0, async arrayBuffer() { this.reads++; if (this.gone) throw Error("NotReadableError"); return this.now || new Uint8Array(bytes).buffer; }}));
    const read = async (chosen, before = () => {}) => { const input = []; for (const f of chosen) input.push(await C.open(f)); before(); const r = await ending(C.import(input, {translator: "kicad"}).then(r => measure(r.model))); return {...r, input}; };
    const whole = files(), good = await read(whole);
    assert.ok(good.value[0].length); assert.deepEqual([whole.map(f => f.reads), good.input.map(f => f.bytes.byteLength)], [[1, 1], [0, 0]], "read once, and the page holds no copy"); await quiet("chosen files");
    const twice = files(); faults = [loss(3)]; assert.deepEqual((await read(twice)).value, good.value); assert.deepEqual(twice.map(f => f.reads), [2, 2]); await quiet("chosen files, lost once");
    for (const change of [f => { f.gone = true; }, f => { f.lastModified = 2; }, f => { f.size++; }, f => { f.now = new ArrayBuffer(9); }]) {
      const chosen = files(), from = page.started.length; faults = [loss(3)];
      assert.equal((await read(chosen, () => change(chosen[1]))).error, "The import stopped: its background worker stopped, and demo.kicad_pcb has changed or is gone, so it could not be read again. Nothing was changed. Choose the files again.");
      assert.equal(page.started.slice(from)[1].asked.length, 0, "no mixture of old and new files is sent"); await quiet("a chosen file that changed");
    }
  }
  { // an export copies the open project when a worker takes it, but not in the middle of a drag
    const run = async () => (await C.export("netlist-csv", example, {source: "schematic"})).files[0].text, good = await run(), part = example.documents.flatMap(d => d.items).find(i => i.kind === "part" && good.includes(i.ref)), {ref} = part;
    let drop = null;
    const now = WaffleNavHost.afterWorkspaceGesture; WaffleNavHost.afterWorkspaceGesture = copy => new Promise(resolve => { drop = () => resolve(copy()); });
    part.ref = "DRAGGED"; const out = run(); await asked(() => drop); part.ref = ref; drop();
    assert.equal(await out, good); WaffleNavHost.afterWorkspaceGesture = now; await quiet("an export during a drag");
  }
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
