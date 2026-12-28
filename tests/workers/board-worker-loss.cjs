"use strict";
// The two board workers (app/packages/pcb-pours/live-pour-client.js) lost on each thing they are asked, before and after
// the work, silent, and blocked: the live refill's and the design rule check's, each the app's own on a thread. The answer
// is what it would have been, or it fails and says why. Nothing waits for ever, and after two losses in a row nothing is
// asked until someone tries again. (What the editor does then: live-pour-worker.cjs and browser-drc-messages.js.)
const assert = require("node:assert/strict"), {isDeepStrictEqual} = require("node:util"), {appFile} = require("../support/app-source-paths.cjs");
require("../support/pour-oracle.cjs");
const scoped = require("../checks/support/scope-board.cjs");
for (const name of ["rooms", "dfa", "query-exchange", "undo-store", "finding-table", "worker-pool", "job-host", "live-pour-client", "stackup", "rigid-flex", "sch-appearance", "drc-worker-source"]) require(appFile(name + ".js"));
const DRC_SOURCE = WaffleDRCWorkerSource, limits = {}, threads = require("../support/worker-loss.cjs").install({limits}), {lose} = threads;
const {warn} = console, C = WaffleLivePourClient, F = WaffleFaults, U = WaffleUndoStore, J = WaffleJournal;
let told = 0, sources = 0;
F.on(({stopped}) => { if (stopped) told++; });
globalThis.WaffleLazy = {release(name) { assert.equal(name, "WaffleDRCWorkerSource"); globalThis[name] = undefined; },
  async need(name) {
    assert.equal(name, "WaffleDRCWorkerSource"); sources++; globalThis[name] = DRC_SOURCE;
  }};
const ended = (promise, ms = 60000) => Promise.race([promise.then(value => ({value}), error => ({error})),
  new Promise((resolve, reject) => { setTimeout(() => reject(Error("a request never ended")), ms).unref(); })]);
const until = async done => { while (!done()) await new Promise(resolve => setTimeout(resolve, 1)); };
const answer = (data, m) => data.type === "result" && data.id === m.id;
// (What a pass cost, how it was sent and by which worker are its own.)
const plain = value => JSON.parse(JSON.stringify(value, (key, v) => /^ms$|Ms$|^milliseconds$|^mark$|^overBudget$|^transport$|^receive$|^bytes$|^t[A-Z]|^worker$|^request$|^serials$|^pourSerials$/.test(key) ? undefined : v instanceof Map ? [...v] : v));

function open() {
  const {project, doc} = scoped.board(scoped.rng(1), scoped.narrow()), defs = new Map(project.library.map(d => [d.id, d]));
  U.reset(project); J.sync(project);
  return {project, doc, defs, edit(item, fields) { Object.assign(item, fields); J.record(project, {doc, items: [item]}); }};
}
// id: the kernel's name for it; ask(op) -> its answer; type: the message that asks; ways: how many ways it has to start
// a worker; short: its waiting times, made shorter
async function losses({id, ops, ask, type, ways, close, short, revision, board}) {
  // (Each from a new worker, as after a loss: what one has checked before shows in its counts.)
  const whole = {}, run = op => m => m.type === type && (m.operation ?? (m.probe ? "probe" : "refill")) === op;
  for (const op of ops) { close(); const {value, error} = await ended(ask(op)); assert.ok(!error, op + ": " + error?.message); whole[op] = plain(value); }
  for (const op of ops) for (const how of ["asked", "answered"]) {
    const before = threads.started.length;
    lose(run(op), how, answer);
    const {value, error} = await ended(ask(op));
    assert.ok(!error, op + " " + how + ": " + error?.message);
    assert.ok(isDeepStrictEqual(plain(value), whole[op]), op + " " + how + ": the same answer");
    assert.deepEqual([threads.left(), threads.started.length - before, threads.alive()], [0, 1, 1], op + " " + how);
    const row = F.record().at(-1);
    assert.deepEqual([row.service, row.kind, row.attempt, row.outcome, row.revision], [id, "crash", 1, "restarted", revision()]);
  }
  const [op] = ops;
  { // Lost while the board is being sent, and with nothing asked.
    const time = Date.now();
    threads.started.at(-1).die(); await until(() => !threads.alive());
    assert.ok(F.record().at(-1).time >= time, "it is known when it happens, not when the next one asks");
    lose(m => m.type === "definitions" || m.type === "items");
    assert.ok(!(await ended(ask(op))).error, "one that is lost at rest does not count");
  }
  { // Silence: the request fails and says so, and the next one is answered by another worker.
    Object.assign(limits, short);
    lose(run(op), "silent");
    const {error} = await ended(ask(op));
    assert.ok(error.hung); assert.match(error.message, /stopped responding/);
    assert.equal(F.record().at(-1).kind, "silent");
    for (const ms of Object.keys(limits)) delete limits[ms];
    assert.ok(!(await ended(ask(op))).error);
  }
  { // A newer request while the worker is replaced: the older one ends at once.
    lose(run(op));
    const old = ended(ask(op));
    await until(() => !threads.left());
    const next = ended(ask(op));
    assert.ok((await old).error.cancelled); assert.ok(!(await next).error);
  }
  { // The same request lost twice, or a worker not started twice: that request, or the service, is given up. Asked again
    // it starts nothing, and works after Try Again.
    for (const all of [false, true]) {
      const count = told;
      if (!all) { lose(run(op)); lose(run(op)); } else {
        threads.started.at(-1).die(); await until(() => !threads.alive()); threads.block(2 * ways);
        assert.match((await ended(ask(op))).error.message, /could not start/);
      }
      const {error} = await ended(ask(op)), before = threads.started.length;
      assert.equal(error.code, "service-failed");
      assert.equal((await ended(ask(op), 100)).error.code, "service-failed");
      assert.deepEqual([threads.started.length, threads.alive(), told], [before, 0, count + 1]);
      const failed = F.failed(); assert.equal(failed.length, 1);
      assert.ok(all ? failed[0].id === id : failed[0].id.startsWith(id + ":") && failed[0].says.includes("“" + board + "”"), "the notice names what was given up");
      assert.ok(error.message.startsWith(failed[0].says) && !JSON.stringify(F.record()).includes(board), "the record does not");
      // The other operations of a check go on.
      if (!all && id === "drc") { assert.ok(!(await ended(ask(ops[1]))).error); }
      F.retry(failed[0].key);
      const again = await ended(ask(op));
      assert.ok(!again.error, "Try Again works: " + again.error?.message); assert.ok(isDeepStrictEqual(plain(again.value), whole[op]));
    }
  }
  { // One start that fails says why, and the next request tries again. Closed, it ends what waits and leaves nothing.
    close(); threads.block(ways);
    const {error} = await ended(ask(op));
    assert.ok(error.unavailable); assert.match(error.message, /could not start/);
    assert.ok(!(await ended(ask(op))).error);
    lose(run(op), "silent");
    const last = ended(ask(op));
    await until(() => !threads.left());
    close();
    assert.ok((await last).error.cancelled); assert.equal(threads.alive(), 0);
  }
}

require("../support/async-suite.cjs")(async () => {
  console.warn = () => {};
  {
    const {project, doc, defs} = open(), client = C.create(), item = {...doc.items.find(i => i.kind === "via" || i.kind === "track")};
    const refill = probe => client.refill(doc, defs, project, J, new Set(), {}, () => true, probe);
    await losses({id: "refill", ops: ["refill", "probe"], type: "refill", ways: 2, short: {120000: 4000}, close: () => client.close(), revision: () => J.documentVersions(doc, project).seq, board: doc.name,
      ask: op => refill(op === "probe")});
    // A refill ahead of the drop is given up with its worker; the drop's own is answered.
    for (const how of ["asked", "answered"]) {
      await refill(false);
      lose(m => m.type === "speculateRefill", how, answer);
      const ahead = client.speculate(doc, {overlay: [{id: item.id, item}], defs, project, journal: J});
      WaffleHoldings.look(performance.now() + 60000, 0); assert.deepEqual(WaffleHoldings.list().map(x => [x.id, x.state]), [["refill", "busy"]], "nobody lets go of it meanwhile");
      await until(() => !threads.left());
      assert.equal((await ended(ahead)).value, null); assert.ok(!(await ended(refill(false))).error);
    }
    client.close();
  }
  {
    const {project, doc, defs} = open(), session = {}, version = J.documentVersions(doc, project);
    await losses({id: "drc", ops: ["batch", "online", "extra", "report", "certificates", "nets"], type: "drc", ways: 1, short: {180000: 4000, 360000: 4000}, close: () => session.worker?.close(), revision: () => version.seq, board: doc.name,
      ask: operation => C.check(doc, defs, project, () => true, {operation, version, budget: 1e6, checkPours: true, shorts: true, unrouted: true, extra: "acuteAngle", nets: ["GND"], seedOnline: false}, session)});
    assert.ok(sources > 10 && globalThis.WaffleDRCWorkerSource === undefined, "each worker's source text is loaded for it, and let go");
    session.worker?.close();
  }
  {
    // Two boards asking at once while the worker text is loading both start their workers before it is released.
    const {project, doc, defs} = open(), second = structuredClone(doc);
    second.id = doc.id + "-2"; second.name = doc.name + " 2";
    project.documents.push(second);
    U.reset(project); J.sync(project);
    globalThis.WaffleDRCWorkerSource = undefined;
    const savedNeed = globalThis.WaffleLazy.need;
    let loading = null, loads = 0;
    globalThis.WaffleLazy.need = name => {
      if (name === "WaffleFaultNotice") return Promise.resolve({show() { told++; }});
      if (globalThis[name]) return Promise.resolve(globalThis[name]);
      return loading ??= new Promise(resolve => setTimeout(() => { loads++; globalThis[name] = DRC_SOURCE; loading = null; resolve(DRC_SOURCE); }, 20));
    };
    const a = {}, b = {};
    const ask = (board, s) => C.check(board, defs, project, () => true,
      {operation: "online", version: J.documentVersions(board, project), budget: 1e6}, s);
    try {
      const first = await Promise.all([ended(ask(doc, a)), ended(ask(second, b))]);
      assert.deepEqual(first.map(r => r.error || null), [null, null], "two boards asking at once both check");
      assert.deepEqual([loads, globalThis.WaffleDRCWorkerSource], [1, undefined], "loaded once, released after both started");
      const again = await Promise.all([ended(ask(doc, a)), ended(ask(second, b))]);
      assert.deepEqual(again.map(r => r.error || null), [null, null], "both workers stay warm for the next check");
    } finally {
      a.worker?.close(); b.worker?.close();
      globalThis.WaffleLazy.need = savedNeed;
    }
  }
  console.warn = warn;
  threads.restore();
  console.log("board-worker-loss: ok (" + threads.started.length + " workers)");
}, {exit: true});
