"use strict";
// Signal-integrity API and extension edit paths under hostile callers.
//   scripts/test-jsc.sh security-si        or      node tests/analysis/security-si.cjs
const assert = require("node:assert/strict");
for (const m of ["model", "parts", "spatial", "altium-rules", "connectivity", "rules", "dfa", "rooms", "pcb-appearance", "pcb-draw", "stackup", "autorouter", "fanout",
  "board-edit", "autoplace", "route-planner", "plane-planner", "eco", "annotate", "polygon-pour", "bom", "length-tuning", "proposal", "commit", "headless-keeper", "atrium-api", "field-solver"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
require("../support/api-calls.cjs");
const A = Waffle, API = WaffleAPI, FS = WaffleFieldSolver;

// WaffleWorkerPool.blobWorker revokes each Blob URL 30 s later through the global URL, after these
// tests have restored it. JavaScriptCore has no URL, so a revoke-only stand-in answers that late call.
const restoreURL = saved => { globalThis.URL = saved || {revokeObjectURL() {}}; };

// P3 (Medium): api.simulation.fieldSolve(geom) runs WaffleFieldSolver.async in a worker. When the
// worker took longer than 10 s, async() terminated it, marked the worker broken and solved the same
// cross-section again synchronously on the UI thread. A 1.5 KB generic cross-section (40 thin
// conductors) solves for minutes, so any extension with read:project froze the editor, and every
// later solve ran on the UI thread. A timeout now resolves {ok: false} and keeps the worker path.
async function fieldSolveTimeoutStaysOffTheUIThread() {
  const saved = {Worker: globalThis.Worker, Blob: globalThis.Blob, URL: globalThis.URL, setTimeout: globalThis.setTimeout, solve: null};
  let made = 0;
  globalThis.Worker = class { constructor() { made++; } postMessage() { /* never answers: a slow solve */ } terminate() {} };
  globalThis.Blob = globalThis.Blob || class { constructor(parts) { this.parts = parts; } };
  globalThis.URL = {createObjectURL: () => "blob:x", revokeObjectURL() {}};
  globalThis.setTimeout = (f, ms, ...a) => saved.setTimeout(f, ms >= 10000 ? 0 : ms, ...a);
  try {
    const geom = {structure: "microstrip", w: 0.3, h: 0.2, er: 4.3};
    const r = await FS.async(geom);
    assert.equal(made, 1, "the solve was sent to a worker");
    assert.equal(r.ok, false, "a timed-out solve is reported, not re-run on the UI thread");
    assert.match(r.error, /longer than 10 s/);
    await FS.async(geom);
    assert.equal(made, 2, "a timeout does not mark the worker broken; the next solve uses a worker too");
  } finally {
    globalThis.Worker = saved.Worker; globalThis.Blob = saved.Blob; restoreURL(saved.URL); globalThis.setTimeout = saved.setTimeout;
  }
}

// One worker serves consecutive solves instead of a new worker (and a fresh solver compile) per solve,
// and answers stay matched to their own requests.
async function fieldSolvesShareOneWorker() {
  const saved = {Worker: globalThis.Worker, Blob: globalThis.Blob, URL: globalThis.URL};
  let made = 0;
  globalThis.Worker = class {
    constructor() { made++; }
    postMessage({id, geom}) { if (typeof geom.cb === "function") throw new Error("DataCloneError"); Promise.resolve().then(() => this.onmessage?.({data: {type: "result", id, result: {ok: true, w: geom.w}}})); }
    terminate() {}
  };
  globalThis.Blob = globalThis.Blob || class { constructor(parts) { this.parts = parts; } };
  globalThis.URL = {createObjectURL: () => "blob:y", revokeObjectURL() {}};
  try {
    const geom = w => ({structure: "microstrip", w, h: 0.2, er: 4.3});
    const [a, b] = await Promise.all([FS.async(geom(0.3)), FS.async(geom(0.4))]);
    assert.deepEqual([a.w, b.w], [0.3, 0.4], "each answer goes to its own solve");
    await FS.async(geom(0.5));
    assert.equal(made, 1, "consecutive solves reuse one worker");
    // A request the worker cannot take is answered at once and leaves nothing queued in front of later solves.
    const bad = await FS.async({...geom(0.6), cb: () => 0}).catch(e => ({thrown: e}));
    assert.equal(bad.ok, false);
    assert.equal((await FS.async(geom(0.7))).w, 0.7);
    assert.equal(made, 1);
  } finally {
    globalThis.Worker = saved.Worker; globalThis.Blob = saved.Blob; restoreURL(saved.URL);
  }
}

// Follow-up of the si-sim fix (atrium-api.js fork(): project-level fields are deep-copied only for
// touched === "all"). The host-feature edits (annotate, pour, route, fanout, AI planning) compute on a
// fork and must not write anything into the live project before the user approves. Declined here.
async function featureEditsDoNotWriteThrough() {
  const base = WaffleParts.example(), pcb = base.documents.find(d => d.kind === "pcb");
  pcb.items = pcb.items.filter(i => i.kind !== "track" && i.kind !== "via");
  for (const i of base.documents.flatMap(d => d.items)) if (i.ref) i.ref = i.ref.replace(/\d+$/, "?");
  base.simulation = {models: {}, settings: {probe: {a: 1}}};
  for (const name of ["route", "fanout", "pour", "annotate.apply", "autoplace", "routePlan"]) {
    const h = API.headless(A.clone(base), {extension: {id: "x", permissions: {"read:project": true, "propose:edits": true}}, approve: () => false});
    const before = JSON.stringify(h.project);
    const r = await h.call(name, [{}], false);
    assert.ok(r && !r.applied, name + " was declined");
    assert.equal(JSON.stringify(h.project), before, name + " left the live project untouched before approval");
  }
  // An untrusted proposal's dry run (submit) never writes project-level fields through either.
  const h = API.headless(A.clone(base), {extension: {id: "x", permissions: {"read:project": true, "propose:edits": true}}, approve: () => false});
  const before = JSON.stringify(h.project);
  const r = await h.call("proposals.submit", [{format: "atrium-ai", version: 2, project: h.project.name,
    ops: [{op: "set", target: "project", path: ["simulation", "settings", "probe", "a"], before: 1, after: 2}]}], false);
  assert.ok(r.declined || r.applied === 0);
  assert.equal(JSON.stringify(h.project), before, "a declined proposal changed nothing");
}

require("../support/async-suite.cjs")(async () => {
  await fieldSolveTimeoutStaysOffTheUIThread();
  await fieldSolvesShareOneWorker();
  await featureEditsDoNotWriteThrough();
  console.log("security-si ok");
});
