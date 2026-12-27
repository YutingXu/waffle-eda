"use strict";
// The design worker (app/shell/loader-workers/design-worker-client.js) lost on each of its operations, before and after
// the work, silent, and blocked: the request is answered as if nothing had happened, or it fails and says why. Nothing
// waits for ever, and after two losses in a row nothing is asked until someone tries again. The app's own worker, on a thread.
const assert = require("node:assert/strict"), {isDeepStrictEqual} = require("node:util"), {appFile} = require("../support/app-source-paths.cjs");
require("../support/pour-oracle.cjs");
for (const name of ["project-session", "undo-store", "worker-pool", "job-host", "design-worker-client"]) require(appFile(name + ".js"));
const {warn} = console;
let told = 0;
globalThis.WaffleLazy = {need: async () => ({show() { told++; }})};
const limits = {}, threads = require("../support/worker-loss.cjs").install({limits}), {lose} = threads;
const D = WaffleDesignWorker, F = WaffleFaults, U = WaffleUndoStore;
const run = op => m => m.type === "run" && m.operation === op, answer = (data, m) => data.type === "result" && data.id === m.id;

function open() {
  const project = WaffleParts.example(), board = project.documents.find(d => d.kind === "pcb"), listeners = {};
  U.reset(project); U.sync(project);
  let revision = 1;
  const host = {project: () => project, revision: () => revision, on: (name, fn) => { (listeners[name] ||= []).push(fn); },
    say: (name, detail) => { for (const fn of listeners[name] || []) fn(detail); }};
  return {project, board, host, listeners, sheet: project.documents.find(d => d.kind === "schematic"),
    edit(item, fields) { Object.assign(item, fields); U.record(project, {doc: board, items: [item]}); revision++; host.say("change", {}); }};
}
function operations({board, sheet}) {
  const find = {query: "R", scope: "project"}, documentId = board.id;
  return {"query-search": {query: "track", documentId, limit: 20, fields: ["width"]}, "query-selection": {query: "part", documentId}, "query-warm": {documentId},
    "query-saved": {}, "query-fields": {kind: "part", prefix: ""}, "query-lint": {query: "track where width < 1", documentId},
    "find-search": {key: "a", options: find}, "find-replace": {key: "a", options: find, replacement: "Z", all: true},
    "eco-compare": {boardId: documentId}, "pcb-creepage-evidence": {docId: documentId, locale: "en"}, "schematic-navigator": {}, "schematic-nets": {docId: sheet.id},
    "schematic-connections": {}, "schematic-live": {check: true}, "schematic-insights": {docId: sheet.id, locale: "en", options: {}}};
}
const ended = (promise, ms = 20000) => Promise.race([promise.then(value => ({value}), error => ({error})),
  new Promise((resolve, reject) => { setTimeout(() => reject(Error("a request never ended")), ms).unref(); })]);
// (What a pass cost is its own.)
const plain = value => JSON.parse(JSON.stringify(value, (key, v) => key === "ms" || key === "time" || key === "cursor" || key === "generation" ? undefined : v));

require("../support/async-suite.cjs")(async () => {
  console.warn = () => {};
  const o = open(), {host} = o, all = operations(o), whole = {};
  for (const [op, args] of Object.entries(all)) {
    const {value, error} = await ended(D.run(host, op, args));
    whole[op] = error ? error.message : plain(value);
  }
  assert.equal(threads.started.length, 1);
  assert.ok(Object.values(whole).filter(v => typeof v === "object").length >= 13, "the operations answer");
  for (const [op, args] of Object.entries(all)) for (const how of ["asked", "answered"]) {
    const before = threads.started.length, rows = F.record().length;
    lose(run(op), how, answer);
    const [{value, error}, other] = await Promise.all([ended(D.run(host, op, args)), ended(D.run(host, "query-saved", {}))]);
    assert.ok(isDeepStrictEqual(error ? error.message : plain(value), whole[op]), op + " " + how);
    assert.ok(!other.error, "what waited beside it is answered too");
    assert.deepEqual([threads.left(), threads.started.length - before, threads.alive()], [0, 1, 1], op + " " + how);
    const row = F.record().at(-1);
    assert.deepEqual([row.service, row.kind, row.attempt, row.outcome, row.revision], ["design-worker", "crash", 1, "restarted", 1]);
    assert.ok(F.record().length === Math.min(64, rows + 1), "one loss, one row");
  }
  { // Lost while the design is being sent, and with no request at all.
    const {items} = o.board;
    o.edit(items.find(i => i.kind === "track"), {width: 2.5});
    lose(m => m.type === "commit");
    assert.ok(!(await ended(D.run(host, "query-search", all["query-search"]))).error);
    const time = Date.now();
    threads.started.at(-1).die();
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.ok(F.record().at(-1).time >= time, "it is known when it happens");
    const {value} = await ended(D.run(host, "query-search", {...all["query-search"], query: "track where width = 2.5"}));
    assert.equal(value.count ?? value.objects?.length, 1, "the new worker has the design as it is now");
  }
  { // Silence: that request fails, and says so; one asked beside it is answered by the next worker.
    limits[60000] = 3000;
    lose(run("query-search"), "silent");
    const [asked, beside] = await Promise.all([ended(D.run(host, "query-search", all["query-search"])), ended(D.run(host, "query-saved", {}))]);
    assert.match(asked.error.message, /design worker stopped responding/); assert.ok(!beside.error);
    assert.equal(F.record().at(-1).kind, "silent"); assert.equal(threads.alive(), 1);
    delete limits[60000];
  }
  { // A request given up while its worker is replaced ends at once, and an edit meanwhile cancels as ever.
    const controller = new AbortController();
    lose(run("schematic-live"));
    const asked = ended(D.run(host, "schematic-live", {check: true}, {signal: controller.signal}));
    while (threads.left()) await new Promise(resolve => setTimeout(resolve, 1));
    controller.abort();
    assert.equal((await asked).error.name, "AbortError");
    assert.ok(!(await ended(D.run(host, "query-saved", {}))).error); // (a success: the count begins anew)
    lose(run("query-search"));
    const old = ended(D.run(host, "query-search", all["query-search"]));
    while (threads.left()) await new Promise(resolve => setTimeout(resolve, 1));
    o.edit(o.board.items.find(i => i.kind === "track"), {width: 2.75});
    assert.equal((await old).error.name, "AbortError");
    assert.ok(!(await ended(D.run(host, "query-saved", {}))).error);
  }
  { // Twice in a row, or not started twice: it has failed. Later requests end at once and start nothing, until Try Again.
    for (const fail of [() => { lose(run("query-search")); lose(run("query-search")); }, () => { threads.started.at(-1).die(); threads.block(2); }]) {
      let event = null;
      const off = F.on(e => { if (e.state === "failed") event = e; });
      fail();
      await new Promise(resolve => setTimeout(resolve, 20));
      for (let k = 0; k < 3 && !event; k++) await ended(D.run(host, "query-search", all["query-search"]));
      assert.equal(event?.id, "design-worker");
      const before = threads.started.length, {error} = await ended(D.run(host, "query-saved", {}), 50);
      assert.equal(error.code, "service-failed"); assert.equal(threads.started.length, before); assert.equal(threads.alive(), 0);
      F.retry(event.key); off();
      const again = await ended(D.run(host, "query-search", all["query-search"]));
      assert.ok(!again.error, "Try Again works");
    }
    assert.equal(told, 2, "the user is told once for each");
  }
  { // The project is replaced: nothing of the old one is asked again, and a failure of its worker is over.
    lose(run("query-search"));
    const old = ended(D.run(host, "query-search", all["query-search"]));
    host.say("replace");
    assert.equal((await old).error.name, "AbortError");
    assert.equal(threads.alive(), 0);
  }
  console.warn = warn;
  threads.restore();
  console.log("design-worker-loss: ok (" + threads.started.length + " workers)");
}, {exit: true});
