"use strict";
// Letting go of the refill and DRC workers through WaffleHoldings (by idle timeout or total limit) and
// rebuilding them produces the exact same poured copper and DRC findings, without recording any failure.
const assert = require("node:assert/strict"), {appFile} = require("../support/app-source-paths.cjs");
require("../support/pour-oracle.cjs");
const scoped = require("../checks/support/scope-board.cjs");
for (const name of ["rooms", "dfa", "query-exchange", "undo-store", "finding-table", "worker-pool", "job-host", "live-pour-client", "stackup", "rigid-flex", "sch-appearance", "drc-worker-source"])
  require(appFile(name + ".js"));
const DRC_SOURCE = WaffleDRCWorkerSource, threads = require("../support/worker-loss.cjs").install({});
const {warn} = console, C = WaffleLivePourClient, F = WaffleFaults, H = WaffleHoldings, P = WafflePCBPours, U = WaffleUndoStore, J = WaffleJournal;
globalThis.WaffleLazy = {
  release(name) { if (name === "WaffleDRCWorkerSource") globalThis[name] = undefined; },
  async need(name) { if (name === "WaffleDRCWorkerSource") globalThis[name] = DRC_SOURCE; }
};
const plain = value => JSON.parse(JSON.stringify(value, (key, v) =>
  /^ms$|Ms$|^milliseconds$|^mark$|^overBudget$|^transport$|^receive$|^bytes$|^t[A-Z]|^worker$|^request$|^serials$|^pourSerials$/.test(key)
    ? undefined : v instanceof Map ? [...v] : v));
const findingsOf = result => {
  const p = plain(result);
  const sort = list => (list || []).map(x => JSON.stringify(x)).sort();
  return {complete: p.complete, violations: sort(p.violations), netWide: sort(p.netWide)};
};
const copperOf = result => {
  const runs = result.runs || new Map();
  return (result.rows || []).map(row => {
    if (typeof row === "number") return row;
    if (row.runs) {
      const region = {...row.fields};
      const resolved = row.runs.map(id => runs.get(id)).filter(Boolean);
      return {polygon: region.polygon, layer: region.layer, net: region.net,
        runs: resolved.map(r => ({n: r.n, bytes: [...r.bytes], arcs: r.arcs ? [...r.arcs] : null}))};
    }
    return {polygon: row.polygon, layer: row.layer, net: row.net, data: P.copperText(row) ?? row.data, arcs: row.arcs ?? null};
  });
};

require("../support/async-suite.cjs")(async () => {
  console.warn = () => {};
  const {project, doc} = scoped.board(scoped.rng(1), scoped.narrow());
  const defs = new Map(project.library.map(d => [d.id, d]));
  U.reset(project); J.sync(project);
  const edit = (item, fields) => { Object.assign(item, fields); J.record(project, {doc, items: [item]}); };
  let needed = true;
  const refillClient = C.create(undefined, undefined, () => needed);
  const drcSession = {};
  const askRefill = () => refillClient.refill(doc, defs, project, J, new Set(), {}, () => true, false);
  const askDrc = operation => C.check(doc, defs, project, () => true,
    {operation, version: J.documentVersions(doc, project), budget: 1e6, checkPours: true, shorts: true, unrouted: true, needed: () => needed, seedOnline: false}, drcSession);

  // Warm pass + incremental edit on both workers.
  await askRefill();
  await askDrc("online");
  const track = doc.items.find(i => i.kind === "track");
  edit(track, {points: track.points.map(([x, y]) => [x + 0.3, y])});
  const warmRefill = await askRefill();
  const warmOnline = await askDrc("online");
  const warmBatch = await askDrc("batch");
  assert.deepEqual(H.list().map(x => x.id).sort(), ["drc", "refill"]);
  assert.equal(threads.alive(), 2);

  // 1. Let go after WARM idle (needed = false) and rebuild.
  needed = false;
  H.look(performance.now() + H.WARM);
  assert.equal(threads.alive(), 0, "rested workers are terminated");
  assert.deepEqual(H.list(), []);
  assert.deepEqual(H.gone().slice(-2).map(x => x.why), ["rested", "rested"]);
  assert.deepEqual(F.record(), [], "letting go is not a service failure");

  needed = true;
  const rebuiltRefill = await askRefill();
  const rebuiltOnline = await askDrc("online");
  const rebuiltBatch = await askDrc("batch");
  assert.deepEqual(copperOf(rebuiltRefill), copperOf(warmRefill), "copper matches after idle letGo + rebuild");
  assert.deepEqual(findingsOf(rebuiltOnline), findingsOf(warmOnline), "online DRC findings match after idle letGo + rebuild");
  assert.deepEqual(findingsOf(rebuiltBatch), findingsOf(warmBatch), "batch DRC findings match after idle letGo + rebuild");

  // 2. Let go over a small total while needed = true (after WARM), edit again, and compare with a cold build.
  H.look(performance.now() + H.WARM, 1);
  assert.equal(threads.alive(), 0, "over-total workers are terminated");
  assert.deepEqual(H.gone().slice(-2).map(x => x.why), ["total", "total"]);
  assert.deepEqual(F.record(), [], "over-total letGo is not a service failure");

  edit(track, {points: track.points.map(([x, y]) => [x - 0.15, y])});
  const afterTotalRefill = await askRefill();
  const afterTotalBatch = await askDrc("batch");

  // Fresh cold comparison on separate clients.
  refillClient.close(); drcSession.worker?.close();
  const coldRefillClient = C.create(), coldDrcSession = {};
  const coldRefill = await coldRefillClient.refill(doc, defs, project, J, new Set(), {}, () => true, false);
  const coldBatch = await C.check(doc, defs, project, () => true,
    {operation: "batch", version: J.documentVersions(doc, project), budget: 1e6, checkPours: true, shorts: true, unrouted: true, seedOnline: false}, coldDrcSession);
  assert.deepEqual(copperOf(afterTotalRefill), copperOf(coldRefill), "copper matches cold build after over-total letGo + edit");
  assert.deepEqual(plain(afterTotalBatch), plain(coldBatch), "batch DRC matches cold build after over-total letGo + edit");

  coldRefillClient.close(); coldDrcSession.worker?.close();
  assert.deepEqual(H.list(), []);
  assert.deepEqual(F.record(), []);
  console.warn = warn;
  threads.restore();
  console.log("holdings-rebuild: ok (" + threads.started.length + " workers)");
}, {exit: true});
