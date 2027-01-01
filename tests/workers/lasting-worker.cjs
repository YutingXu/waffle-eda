"use strict";
// The one lasting worker of a service that holds state (app/shell/loader-workers/job-host.js lasting), on stand-ins for
// its worker: each way it can be lost, for each of the three recoveries. Whatever happens, every request ends, and once.
// (Each service has its own suite with its real worker: folder-worker-loss.cjs, and *-worker-loss.cjs beside this file.)
const {assert, withOwnTime} = require("../support/kernel-test.cjs");
require("../../app/shell/problems-diagnostics/diagnostics.js");
require("../../app/shell/loader-workers/job-host.js");
const F = WaffleFaults, H = WaffleJobHost, warn = console.warn;
console.warn = () => {};
let told = 0;
WaffleDiagnostics.onFault(() => { told++; });
const tick = () => new Promise(resolve => setTimeout(resolve, 0));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
const lostError = () => Object.assign(Error("Out of memory"), {code: "worker-lost"});
const said = promise => Promise.race([promise.then(value => value, error => error.code || error.name === "AbortError" && error.name || error.message), pause(3000).then(() => "never ended")]);

// faults: what the next requests meet, in order: "dies" (with all that was asked), "hangs", "outdated", or an error's text.
function make({recovery = "rebuild", restarts = 1, ...options} = {}) {
  const log = [], faults = [], ios = [];
  let blocked = 0, retried = 0;
  const service = {id: "test", owner: "test", recovery, restarts, name: "test check", says: "Tests stopped.", retried: () => retried++};
  const worker = H.lasting({service, holding: {bytes: () => 1e6}, start(heard, lost) {
    if (blocked) { blocked--; throw Error("Workers are blocked."); }
    const n = ios.length + 1, waiting = new Set(), io = {alive: true, heard, lost, waiting,
      die() { io.alive = false; for (const reject of [...waiting]) reject(lostError()); waiting.clear(); },
      run(x) {
        if (!io.alive) return Promise.reject(lostError());
        log.push(n + ":" + x);
        return new Promise((resolve, reject) => {
          waiting.add(reject);
          const fault = faults.shift(), end = (how, v) => setTimeout(() => { if (waiting.delete(reject)) how(v); }, 0);
          if (fault === "dies") setTimeout(io.die, 0);
          else if (fault === "outdated") end(reject, Object.assign(Error("outdated"), {code: "worker-outdated"}));
          else if (fault === "hangs") return;
          else if (fault) end(reject, Error(fault)); else end(resolve, x + "!");
        });
      },
      close(error) { io.alive = false; io.closed = (io.closed || 0) + 1; for (const reject of [...waiting]) reject(error || Error("closed")); waiting.clear(); }};
    ios.push(io);
    return options.later ? tick().then(() => io) : io;
  }, ...options});
  return {worker, log, faults, ios, block: n => { blocked = n; }, retried: () => retried, alive: () => ios.filter(io => io.alive).length};
}

require("../support/async-suite.cjs")(() => withOwnTime(async () => {
  for (const later of [false, true]) {
    const t = make({later}), {worker, log, faults} = t;
    assert.deepEqual(await Promise.all([worker.run("a"), worker.run("b")]), ["a!", "b!"]);
    faults.push(null, "dies");
    assert.deepEqual(await Promise.all(["c", "d", "e"].map(x => said(worker.run(x)))), ["c!", "d!", "e!"], "one lost worker is replaced, and nobody notices");
    assert.deepEqual(log, ["1:a", "1:b", "1:c", "1:d", "1:e", "2:d", "2:e"]);
    assert.equal(worker.state, "ready");
    t.ios[1].die();
    assert.equal(await said(worker.run("f")), "f!", "one lost while idle is found by the next request");
    faults.push("No such net.");
    assert.equal(await said(worker.run("g")), "No such net.", "a worker's own error is the request's, and loses nothing");
    assert.equal(t.ios.length, 3); assert.equal(t.alive(), 1);
    worker.close(Error("closed")); assert.equal(t.alive(), 0);
  }
  { // Past its restarts the service has failed: all that waits ends, and nothing starts until someone tries again.
    const {worker, faults, ios, log, retried, alive} = make();
    let stops = 0;
    const off = F.on(e => { stops += e.stopped; });
    faults.push("dies", null, "dies", "dies");
    assert.deepEqual(await Promise.all([said(worker.run("a")), said(worker.run("b"))]), ["worker-stopped", "service-failed"]);
    assert.deepEqual([worker.state, stops, ios.length, alive(), told], ["failed", 1, 3, 0, 1]);
    await assert.rejects(worker.run("c"), /^Error: Tests stopped\. Out of memory$/);
    assert.deepEqual([ios.length, log], [3, ["1:a", "1:b", "2:a", "3:b"]], "after a loss each goes alone");
    worker.retry(); off();
    assert.equal(retried(), 1);
    assert.equal(await said(worker.run("d")), "d!");
    worker.close();
  }
  { // An answer that was on its way when the worker was lost counts, and is not asked for again.
    const t = make(), {worker, ios, log} = t;
    const a = said(worker.run("a")), b = said(worker.run("b"));
    t.faults.push(null, "dies");
    const c = worker.run("c"), d = worker.run("d");
    assert.deepEqual([await a, await b, await said(c), await said(d)], ["a!", "b!", "c!", "d!"]);
    assert.deepEqual(log.filter(x => x.endsWith("c")), ["1:c"]); assert.equal(ios.length, 2); worker.close();
  }
  { // With restarts left, only the request that loses its worker twice fails.
    const {worker, faults} = make({restarts: 5});
    faults.push("dies", null, "dies");
    assert.deepEqual(await Promise.all([said(worker.run("a")), said(worker.run("b"))]), ["worker-stopped", "b!"]);
    assert.equal(worker.state, "ready"); worker.close();
  }
  { // Asked again, a request builds its message anew: the one that was posted is empty by then. What is handed over
    // itself is never asked twice, and what still waited is whole.
    for (const recovery of ["rebuild", "discard"]) {
      const got = [], rebuild = recovery === "rebuild"; let left = 1;
      const worker = H.lasting({service: {id: "bytes", owner: "test", recovery, restarts: 1, name: "test check", says: "Stopped."}, holding: {bytes: () => 1e6}, start: () => ({close() {},
        async run(bytes) {
          const message = rebuild ? bytes.slice() : bytes, there = structuredClone(message, {transfer: [message.buffer]});
          got.push(there.join()); assert.equal(message.length, 0);
          await tick(); if (left-- > 0) throw lostError();
          return there.length;
        }})});
      const ask = n => { const p = worker.run(new Uint8Array(n).fill(n)); return p.catch(e => e.code); };
      assert.deepEqual([await ask(2), await ask(3)], [rebuild ? 2 : "worker-lost", 3]);
      assert.deepEqual(got, rebuild ? ["2,2", "2,2", "3,3,3"] : ["2,2", "3,3,3"]); worker.close();
    }
  }
  { // What a request is about: the one that always loses its worker is given up, and refused until it is tried again.
    const subject = x => ({id: x[0], says: x[0] + " stopped."}), {worker, faults, ios, log, retried} = make({subject});
    faults.push("dies", null, "dies"); const count = told;
    assert.deepEqual(await Promise.all([said(worker.run("a")), said(worker.run("b"))]), ["service-failed", "b!"]);
    await assert.rejects(worker.run("a2"), /^Error: a stopped\. Out of memory$/);
    assert.deepEqual([worker.state, log, ios.length, told - count], ["ready", ["1:a", "1:b", "2:a", "3:b"], 3, 1]);
    for (let k = 0; k < 3; k++) { // Tried again it goes alone, and takes nobody along.
      worker.retry(); faults.push(null, "dies"); log.length = 0;
      assert.deepEqual(await Promise.all(["b1", "a3", "b2"].map(x => said(worker.run(x)))), ["b1!", "service-failed", "b2!"]);
      assert.equal(worker.state, "ready"); assert.deepEqual(log.map(x => x.slice(2)), ["b1", "a3", "b2"]);
    }
    assert.equal(retried(), 3); worker.retry();
    assert.equal(await said(worker.run("a4")), "a4!"); worker.retry(); assert.equal(retried(), 4, "nothing is given up: nothing to try");
    worker.close();
  }
  { // The one that is silent, twice.
    const {worker, faults} = make({subject: x => ({id: x[0], says: x[0] + " stopped."}), silenceMs: () => 30});
    faults.push("hangs"); assert.equal(await said(worker.run("a")), "worker-lost");
    faults.push("hangs"); assert.equal(await said(worker.run("a")), "service-failed");
    assert.deepEqual([await said(worker.run("b")), await said(worker.run("a"))], ["b!", "service-failed"]); worker.close();
  }
  { // A loss whose request was given up by its sender is over: later ones have all their tries.
    const {worker, faults, ios} = make(); faults.push("dies", "hangs");
    const a = worker.run("a"), over = said(a); while (ios.length < 2 || !ios[1].waiting.size) await tick();
    a.drop(Error("an edit")); assert.equal(await over, "an edit"); assert.equal(worker.state, "ready"); faults.push("dies");
    assert.equal(await said(worker.run("b")), "b!"); worker.close();
  }
  { // Silence: the request fails at once, and what waited behind it is asked again. heard() begins the time anew.
    const limits = [], {worker, faults, ios, log} = make({silenceMs: (begun, x) => { limits.push((begun ? "begun " : "") + x); return begun ? 60 : 30; }});
    faults.push("hangs", "hangs"); // (b is behind a: neither is answered)
    const [a, b] = [said(worker.run("a")), said(worker.run("b"))];
    assert.deepEqual([await a, await b], ["worker-lost", "b!"]);
    assert.deepEqual([log, F.record().at(-1).kind, ios[0].closed], [["1:a", "1:b", "2:b"], "silent", 1]);
    limits.length = 0; faults.push("hangs");
    const c = said(worker.run("c"));
    ios[1].heard("c");
    assert.deepEqual([limits, await c], [["c", "begun c"], "worker-lost"]);
    worker.close();
  }
  { // Told at once that it is gone, also at rest: the next request finds another. What a failed one was asked starts none.
    const {worker, faults, ios} = make({silenceMs: () => 30});
    await worker.run("a"); ios[0].lost(lostError());
    assert.deepEqual([worker.state, ios[0].closed], ["restarting", 1]);
    assert.equal(await said(worker.run("b")), "b!");
    ios[1].lost(lostError()); faults.push("hangs", "hangs", "dies");
    const [c, d] = [said(worker.run("c")), said(worker.run("d"))];
    assert.deepEqual([await c, await d], ["worker-lost", "service-failed"]); await tick();
    assert.deepEqual([worker.state, ios.length], ["failed", 4]); worker.close();
    const other = make({recovery: "discard", restarts: 0});
    other.faults.push("hangs"); const e = said(other.worker.run("e"));
    other.ios[0].lost(lostError());
    assert.equal(await e, "service-failed"); await tick();
    assert.equal(other.ios.length, 1); other.worker.close();
  }
  { // No start: the request fails with why, and the next one tries again.
    const t = make({restarts: 1});
    t.block(1);
    assert.equal(await said(t.worker.run("a")), "Workers are blocked.");
    assert.equal(await said(t.worker.run("b")), "b!");
    t.block(2); t.worker.close();
    assert.deepEqual([await said(t.worker.run("c")), await said(t.worker.run("c"))], ["Workers are blocked.", "service-failed"]);
    assert.equal(F.record().at(-1).kind, "start"); t.worker.close();
  }
  { // Discard: what was asked is given up, what waited is not asked twice, and the next request has a new worker.
    const {worker, faults, log} = make({recovery: "discard", restarts: 2});
    faults.push("dies");
    assert.equal(await said(worker.run("a")), "worker-lost");
    assert.equal(await said(worker.run("b")), "b!");
    assert.deepEqual(log, ["1:a", "2:b"]); worker.close();
  }
  { // Replay: the new worker is told what it starts from before anything is asked, and what no longer holds is refused.
    const given = [], {worker, faults, log} = make({recovery: "replay", restarts: Infinity, told: x => x === "word",
      async restore(io, n) { given.push(n); await tick(); return x => n && x === "old" ? Object.assign(Error("changed"), {code: "refused"}) : null; }});
    faults.push(null, "dies");
    assert.deepEqual(await Promise.all(["a", "word", "old", "b"].map(x => said(worker.run(x)))), ["a!", true, "refused", "b!"]);
    assert.deepEqual([given, log], [[0, 1], ["1:a", "1:word", "1:old", "1:b", "2:b"]]);
    faults.push("outdated");
    assert.equal(await said(worker.run("c")), "c!", "a worker that lives is told again");
    assert.deepEqual(given, [0, 1, 1], "under the same number");
    faults.push(...Array(8).fill("dies"));
    for (let k = 0; k < 4; k++) assert.equal(await said(worker.run("d" + k)), "worker-stopped");
    assert.equal(await said(worker.run("e")), "e!", "one without a limit is never given up"); worker.close();
  }
  { // A restore that fails ends what waits; the next request tries again.
    let bad = 1;
    const {worker, alive} = make({restarts: 3, restore: async () => { if (bad-- > 0) throw Error("The folder cannot be read."); }});
    assert.equal(await said(worker.run("a")), "The folder cannot be read.");
    assert.equal(alive(), 0); assert.equal(await said(worker.run("b")), "b!"); worker.close();
  }
  { // A worker lost while an async restore resolves is replaced instead of running on null.
    let dropFirst = true;
    const {worker, ios} = make({restarts: 2, async restore(io) { await tick(); if (dropFirst) { dropFirst = false; io.lost(lostError()); } }});
    assert.equal(await said(worker.run("a")), "a!");
    assert.equal(ios.length, 2); worker.close();
  }
  { // Dropped or closed at any moment: asked, waiting for a worker that is starting, or for one that was lost.
    const {worker, ios, faults, log, alive} = make({later: true}), gone = Error("not wanted");
    const a = worker.run("a"); a.drop(gone);
    assert.equal(await said(a), "not wanted"); await tick(); await tick();
    assert.deepEqual(log, []);
    const b = worker.run("b"); worker.close(gone);
    assert.equal(await said(b), "not wanted");
    const c = worker.run("c"), started = ios.length; worker.close(gone);
    assert.equal(await said(c), "not wanted"); await tick(); await tick();
    assert.ok(ios.length >= started); assert.equal(alive(), 0, "a worker that was still starting is let go");
    faults.push("dies");
    const d = worker.run("d");
    const first = ios.at(-1);
    while (first.alive) await tick();
    worker.close(gone);
    assert.equal(await said(d), "not wanted"); await tick(); await tick();
    assert.equal(alive(), 0);
    assert.equal(await said(worker.run("e")), "e!", "after a close the next request begins anew"); worker.close();
  }
  { // What a worker holds is in the record of holdings for as long as it has one, and goes by its rule: never while
    // something is asked of it or its owner says it is busy. That says nothing about failures; the next request starts another.
    let busy = false, needed = true;
    const one = {}, R = WaffleHoldings, {worker, faults, ios, alive} = make({busy: () => busy, holding: {bytes: () => 7, needed: () => needed, of: () => one}});
    const list = () => R.list().map(x => [x.id, x.bytes, x.state].join()), later = () => { R.look(performance.now() + R.WARM); return alive(); };
    assert.deepEqual(list(), []);
    const a = worker.run("a"); assert.deepEqual(list(), ["test,7,busy"]); await a;
    assert.deepEqual([list(), later()], [["test,7,needed"], 1]);
    needed = false; busy = true; assert.deepEqual([list(), later()], [["test,7,busy"], 1]);
    busy = false; const b = worker.run("b"); assert.equal(later(), 1, "one that was asked something stays"); await b;
    assert.deepEqual([later(), list(), worker.state], [0, [], "ready"]);
    faults.push("dies", "dies"); assert.equal(await said(worker.run("b")), "worker-stopped"); assert.equal(await said(worker.run("c")), "c!");
    assert.deepEqual(list(), ["test,7,idle"], "a lost worker is not listed, the one that took its place is");
    // Another project is shown: it goes with what waits. The next request begins anew.
    faults.push("hangs"); const d = said(worker.run("d")), was = ios.length; await tick();
    R.shown(one); assert.equal(alive(), 1); R.shown({}); assert.deepEqual([alive(), list(), await d], [0, [], "AbortError"]);
    assert.equal(await said(worker.run("e")), "e!"); assert.equal(ios.length, was + 1); worker.close(); assert.deepEqual(list(), []);
    // One that is replayed is listed, and only its owner ends it.
    const kept = make({recovery: "replay", restarts: Infinity, holding: {bytes: () => 7, of: () => one}}); await kept.worker.run("a");
    R.shown({}); R.look(1e12, 0); assert.deepEqual([kept.alive(), list()], [1, ["test,7,idle"]]); kept.worker.close(); assert.deepEqual(list(), []);
  }
  { // Asked alone after a loss and then given up, a request lets the next one be asked.
    const t = make(), {worker, log, faults} = t;
    faults.push("dies", "hangs", "hangs");
    const a = worker.run("a"), b = said(worker.run("b")), first = said(a);
    while (t.ios.length < 2 || !t.ios[1].waiting.size) await tick();
    a.drop(Error("not wanted"));
    assert.deepEqual([await first, await b], ["not wanted", "b!"]); assert.deepEqual(log.slice(2), ["2:a", "2:b"]); worker.close();
  }
  { // The late word of a worker that was replaced says nothing of the one that took its place.
    const {worker, ios} = make(); await worker.run("a");
    ios[0].lost(Error("Out of memory")); await worker.run("b"); ios[0].lost(Error("late"));
    assert.deepEqual([ios[1].alive, ios[1].closed, worker.state], [true, undefined, "ready"]); worker.close();
  }
  { // A worker that has begun one request says nothing of the others: each has its own time.
    const {worker, ios, faults} = make({silenceMs: () => 60}); faults.push("hangs", "hangs");
    const b = said(worker.run("b")), a = said(worker.run("a"));
    let stop = false, timer = 0;
    const ping = () => { if (!stop) { ios[0].heard("a"); timer = setTimeout(ping, 10); } };
    timer = setTimeout(ping, 10);
    try {
      assert.equal(await Promise.race([b, pause(400).then(() => "still waiting")]), "worker-lost");
    } finally { stop = true; clearTimeout(timer); }
    await a; worker.close();
  }
  console.warn = warn;
  console.log("lasting-worker: ok");
}));
