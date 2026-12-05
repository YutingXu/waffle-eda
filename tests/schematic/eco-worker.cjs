"use strict";
// The design worker shares one Update PCB plan per board and mirror generation between the
// status bar and Problems. A request that joins after every earlier user cancelled plans again.
const assert = require("node:assert/strict");

const plans = [];
globalThis.WaffleECO = {
  planAsync(project, opts, active) {
    let resolve;
    const result = new Promise(done => { resolve = done; });
    // As WaffleComponentMatch.inSlices: a slice that finds no active user returns null.
    plans.push({opts, finish: () => resolve(active() ? {changes:[{action:"addNet", object:"N" + plans.length}]} : null)});
    return result;
  },
  comparisonSummary: plan => ({count:plan.changes.length})
};
globalThis.WaffleECOFindings = {forBoard: (project, board, plan) => plan.changes.map(c => ({text:c.object}))};
require("../../app/packages/eco-netlist/eco-worker.js");
const W = globalThis.WaffleECOWorker;

const board = {id:"pcb", kind:"pcb", items:[]}, project = {documents:[board]};
const store = {documentIndex: id => id === "pcb" ? 0 : undefined, itemPositions: () => null};
const context = (cache, signal, generation = 1) => ({project, generation, signal, store, cache});
const flush = () => new Promise(resolve => setTimeout(resolve, 0));

(async () => {
  // Two users of one generation share a plan.
  {
    const cache = {}, a = new AbortController(), b = new AbortController();
    const first = W.run("eco-compare", {boardId:"pcb"}, context(cache, a.signal));
    const second = W.run("eco-compare", {boardId:"pcb", summaryOnly:true}, context(cache, b.signal));
    assert.equal(plans.length, 1, "Joined requests share one plan");
    plans[0].finish();
    assert.deepEqual(await first, {findings:[{text:"N1"}]});
    assert.deepEqual(await second, {status:{count:1}});
  }
  // The only user cancels and the plan stops before a second request arrives. The second request
  // must not receive the cancelled plan's null (its caller would plan again on the editor thread).
  {
    plans.length = 0;
    const cache = {}, a = new AbortController(), b = new AbortController();
    const first = W.run("eco-compare", {boardId:"pcb"}, context(cache, a.signal));
    a.abort();
    plans[0].finish();
    const second = W.run("eco-compare", {boardId:"pcb"}, context(cache, b.signal));
    assert.equal(plans.length, 2, "A request after every user cancelled starts its own plan");
    assert.equal(await first, null, "The cancelled request has no result");
    await flush();
    assert.equal(cache.eco.boards.size, 1, "The cancelled plan does not remove its successor");
    plans[1].finish();
    assert.deepEqual(await second, {findings:[{text:"N2"}]});
    const third = W.run("eco-compare", {boardId:"pcb", summaryOnly:true}, context(cache, new AbortController().signal));
    assert.equal(plans.length, 2, "The finished plan serves later requests of the generation");
    assert.deepEqual(await third, {status:{count:1}});
  }
  // A new mirror generation plans again.
  {
    plans.length = 0;
    const cache = {};
    const first = W.run("eco-compare", {boardId:"pcb"}, context(cache, new AbortController().signal, 1));
    plans[0].finish(); await first;
    const next = W.run("eco-compare", {boardId:"pcb"}, context(cache, new AbortController().signal, 2));
    assert.equal(plans.length, 2);
    plans[1].finish();
    assert.deepEqual(await next, {findings:[{text:"N2"}]});
  }
  assert.deepEqual(await W.run("eco-compare", {boardId:"gone"}, context({}, new AbortController().signal)), {error:"The board is no longer loaded."});
  console.log("eco-worker: shared, cancelled-then-joined and per-generation plans");
})().catch(error => { console.error(error); process.exitCode = 1; });
