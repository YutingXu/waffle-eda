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
const D = WaffleDesignWorker, F = WaffleFaults, U = WaffleUndoStore, J = WaffleJournal;
F.on(({stopped}) => { if (stopped) told++; });
const run = op => m => m.type === "run" && m.operation === op, answer = (data, m) => data.type === "result" && data.id === m.id;

function open() {
  const project = WaffleParts.example(), board = project.documents.find(d => d.kind === "pcb"), listeners = {};
  U.reset(project); J.sync(project);
  let revision = 1;
  const host = {project: () => project, revision: () => revision, on: (name, fn) => { (listeners[name] ||= []).push(fn); },
    say: (name, detail) => { for (const fn of listeners[name] || []) fn(detail); }};
  return {project, board, host, listeners, sheet: project.documents.find(d => d.kind === "schematic"),
    edit(item, fields) { Object.assign(item, fields); J.record(project, {doc: board, items: [item]}); revision++; host.say("change", {}); }};
}
function operations({board, sheet}) {
  const find = {query: "R", scope: "project"}, documentId = board.id;
  return {"query-search": {query: "track", documentId, limit: 20, fields: ["width"]}, "query-selection": {query: "part", documentId}, "query-warm": {documentId},
    "query-saved": {}, "query-fields": {kind: "part", prefix: ""}, "query-lint": {query: "track where width < 1", documentId},
    "find-search": {key: "a", options: find}, "find-replace": {key: "a", options: find, replacement: "Z", all: true},
    "eco-compare": {boardId: documentId}, "pcb-creepage-evidence": {docId: documentId, locale: "en"}, "schematic-navigator": {}, "schematic-nets": {docId: sheet.id}, "schematic-wires": {docId: sheet.id},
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
  assert.ok(Object.values(whole).filter(v => typeof v === "object").length >= 14, "the operations answer");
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
  { // The same request twice: it is given up, and the others go on. A worker not started twice: all of it. Asked again it
    // ends at once and starts nothing, until Try Again.
    const what = all["query-search"], says = {false: "Search stopped working for this query.", true: "Search, navigation and the schematic checks stopped working."};
    for (const whole of [false, true]) {
      if (!whole) { lose(run("query-search")); lose(run("query-search")); } else {
        threads.started.at(-1).die(); while (threads.alive()) await new Promise(resolve => setTimeout(resolve, 1)); threads.block(4);
        assert.match((await ended(D.run(host, "query-search", what))).error.message, /could not start|blocked/);
      }
      const {error} = await ended(D.run(host, "query-search", what)), [failed] = F.failed();
      assert.equal(error.code, "service-failed"); assert.equal(failed.says, says[whole]); assert.ok(error.message.startsWith(failed.says));
      if (!whole) for (const op of ["query-fields", "schematic-navigator", "schematic-live"]) assert.ok(!(await ended(D.run(host, op, all[op]))).error, op + " goes on");
      const before = threads.started.length, again = await ended(D.run(host, whole ? "query-saved" : "query-search", whole ? {} : what), 50);
      assert.equal(again.error.code, "service-failed"); assert.deepEqual([threads.started.length, threads.alive()], [before, whole ? 0 : 1]);
      F.retry(failed.key);
      assert.ok(!(await ended(D.run(host, "query-search", what))).error, "Try Again works");
    }
    assert.equal(told, 2, "the user is told once for each");
  }
  { // The project is replaced: nothing of the old one is asked again, and a failure of its worker is over.
    lose(run("query-search"));
    const old = ended(D.run(host, "query-search", all["query-search"]));
    WaffleHoldings.shown({});
    host.say("replace");
    assert.equal((await old).error.name, "AbortError");
    assert.equal(threads.alive(), 0);
  }
  console.warn = warn;
  threads.restore();
  console.log("design-worker-loss: ok (" + threads.started.length + " workers)");
}, {exit: true});
