"use strict";
// A design rule check that is cancelled while it runs ends in its worker at the next step, so the check of the edit
// that overtook it does not wait for it: a Manual DRC, a report, the DFM check and the online engine's whole-board pass. Its edits
// stay for the next check, which finds what a new worker finds. The one check that is finished is the first of the
// online engine when the next starts from it: ended there, one edit after another would begin it again for ever.
// The real worker and client, in one thread. By the worker's clock every step fills its slice, and its turns are long
// enough for what the client sends next to arrive.
// Run: node tests/checks/drc-worker-cancel.cjs
if (!globalThis.process?.versions?.node) return; // The worker's own global needs node:vm.
const assert = require("node:assert/strict"), vm = require("node:vm");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "board-shape", "drc-pours", "polygon-pour", "connectivity", "pcb-text-rich", "drc", "undo-store", "finding-table", "live-pour-client", "drc-worker-source"]) require(appFile(m + ".js"));

const U = WaffleUndoStore, J = WaffleJournal, project = Waffle.project("Cancelled checks"), doc = project.documents.find(d => d.kind === "pcb"), defs = new Map(), past = [], future = [];
const rect = (x, y, X, Y) => [[x, y], [X, y], [X, Y], [x, Y]];
doc.outline = rect(-2, -2, 60, 30);
for (let k = 0; k < 40; k++) doc.items.push({id: "t" + k, kind: "track", layer: "Top", net: "N" + k, width: .12, points: [[k, 0], [k, 5]]});
doc.items.push(WafflePolygonPour.make(rect(0, 10, 50, 20), {id: "pour", net: "GND", layer: "Top", removeDeadCopper: false}));
doc.items.push({id: "near", kind: "track", layer: "Top", net: "N1", width: .2, points: [[5, 20.15], [20, 20.15]]});
Object.assign(doc, {pcbDrawing: {annotations: {}, pours: [WafflePCBPours.region([rect(0, 10, 50, 20)], "Top", "GND", {polygon: "pour"})]}, sourcePourSignature: "0".repeat(16)});
{
  const book = WaffleRules.migrate(WaffleRules.create());
  book.list = book.list.filter(r => r.type === "clearance"); Object.assign(book.list[0], {gap: 1, id: "c"});
  WaffleRules.store(doc, project, book);
}
U.reset(); U.mark(project);
const nudge = id => {
  U.checkpoint(past, future, U.mark(project));
  const k = doc.items.findIndex(i => i.id === id), item = doc.items[k];
  doc.items[k] = {...item, points: item.points.map(([x, y]) => [x + .1, y])};
  J.record(project);
};

// A client over a worker of its own. steps: how many steps of each kind of pass the worker made. started: called as a check starts.
function open(service) {
  const steps = {board: 0, online: 0, pours: 0}, pourModes = [];
  let port = null, starts = 0;
  function makePort() {
    starts++;
    let now = 0;
    const p = port = {terminate() {}};
    const G = vm.createContext({console, setTimeout: fn => setTimeout(fn, 20), clearTimeout, TextEncoder, TextDecoder, structuredClone, WebAssembly, URL, crypto: globalThis.crypto,
      performance: {now: () => now += 1000}});
    G.globalThis = G.self = G;
    G.postMessage = data => { if (data.type === "started") it.started?.(); p.onmessage?.({data}); };
    vm.runInContext(WaffleDRCWorkerSource, G);
    const counted = (name, make) => (...args) => (function* () {
      const run = make(...args);
      for (;;) { steps[name]++; const {done, value} = run.next(); if (done) { if (name === "pours" && value?.mode) pourModes.push(value.mode); return value; } yield value; }
    })();
    const {WaffleRules: R, WaffleDRCOnline: O} = G;
    G.WaffleRules = Object.freeze({...R, ...(R.checkBoardSteps && {checkBoardSteps: counted("board", R.checkBoardSteps)})});
    if (G.WaffleDFM) G.WaffleDFM = Object.freeze({...G.WaffleDFM, steps: counted("board", G.WaffleDFM.steps)});
    G.WaffleDRCOnline = Object.freeze({...O, pourSteps: counted("pours", O.pourSteps),
      create: options => { const engine = O.create(options); return {...engine, ...(engine.updateSteps && {updateSteps: counted("online", engine.updateSteps)})}; }});
    p.postMessage = data => { data = structuredClone(data); data.type === "cancel" ? G.onmessage({data}) : setImmediate(() => G.onmessage({data})); };
    return p;
  }
  const client = WaffleLivePourClient.create(makePort, undefined, undefined, service), it = {client, steps, pourModes, get starts() { return starts; }, crash: msg => port?.onerror?.({message: msg, preventDefault() {}})};
  it.check = operation => {
    const version = J.documentVersions(doc, project, true), outer = [version.floor, version.outer, version.project, version.library].join("/");
    return client.check(doc, defs, project, J, () => true, {operation, version, outer, preferences: {}, checkPours: true, seedOnline: true, budget: 30, limits: {}, inputs: {mask: {policies: [], notes: []}, panels: []}});
  };
  // Starts a check and cancels it as soon as the worker says that it began, with `edit` made and `next` asked for behind it. -> [the answer to next, the steps meanwhile]
  it.overtaken = async (operation, edit, next) => {
    for (const k of Object.keys(steps)) steps[k] = 0;
    let answer, ended;
    const over = new Promise(done => {
      it.started = () => { it.started = null; edit?.(); client.cancel(); answer = it.check(next); done(); };
      ended = assert.rejects(it.check(operation), e => e.cancelled === true);
    });
    await over; await ended;
    return [await answer, {...steps}];
  };
  return it;
}
const found = r => [...r.violations, ...r.pours].map(v => JSON.stringify([v.type, v.id, v.otherId, v.actual, v.required, v.at])).sort();

require("../support/async-suite.cjs")(async () => {
  const fresh = async () => { const w = open(); try { return found(await w.check("online")); } finally { w.client.close(); } };
  const w = open();
  await w.check("online");
  for (const [operation, moved] of [["batch", "t5"], ["report", "t9"], ["dfm", "t13"]]) {
    nudge("t20");   // an edit that no online check read yet
    const [r, steps] = await w.overtaken(operation, () => nudge(moved), "online");
    assert.equal(steps.board, 1, operation + ": it ends at the step after the cancel");
    assert.equal(r.mode, "incremental", operation + ": the online engine keeps its state");
    const all = found(r);
    assert.ok(all.some(v => v.includes("pourClearance")) && all.length > 30, "the board has findings, in poured copper too");
    assert.deepEqual(all, await fresh(), operation + ": the next check read both edits");
  }
  w.client.close();
  { // The first online pass: a Manual DRC does not wait for it, an online check starts from it.
    const a = open(), [, manual] = await a.overtaken("online", null, "batch");
    assert.ok(manual.online < 3, "a Manual DRC does not wait for the online check before it");
    const all = found(await a.check("online"));
    assert.deepEqual(all, await fresh(), "and the online check after it is complete");
    a.client.close();
    const b = open(), [r, steps] = await b.overtaken("online", () => nudge("t12"), "online");
    assert.equal(r.mode, "incremental", "the next online check starts from the pass that it overtook");
    assert.ok(steps.online > 5);
    assert.deepEqual(found(r), await fresh());
    b.client.close();
  }
  { // A drag moves objects in the document itself, which the journal does not tell. The board is copied with nothing in the hand.
    const w = open(), session = {worker: w.client}, k = doc.items.findIndex(i => i.id === "t3"), item = doc.items[k];
    let lifted = false, dropped = [], begins = null;
    const lift = () => { lifted = true; doc.items[k] = {...item, points: item.points.map(([x, y]) => [x + .5, y])}; };
    const putBack = () => { lifted = false; doc.items[k] = item; for (const done of dropped.splice(0)) done(); };
    const drag = {on: () => { if (begins && !--begins.left) { begins = null; lift(); } return lifted; }, over: () => new Promise(done => dropped.push(done))};
    const ask = () => {
      const version = J.documentVersions(doc, project, true), outer = [version.floor, version.outer, version.project, version.library].join("/");
      return WaffleLivePourClient.check(doc, defs, project, () => true, {operation: "online", version, outer, checkPours: true, seedOnline: true, budget: 30, drag}, session);
    };
    const back = async answer => { for (let n = 0; !dropped.length && n < 2000; n++) await new Promise(done => setImmediate(done)); putBack(); return found(await answer); }, want = await fresh();
    lift();
    assert.deepEqual(await back(ask()), want, "asked for in a drag that is taken back");
    begins = {left: 2}; w.client.close();
    assert.deepEqual(await back(ask()), want, "a drag that begins while the board is copied");
    assert.deepEqual(found(await ask()), want, "and the copy is the board as it is");
    w.client.close();
  }
  { // The pour checker's second full run builds its index: a following edit does not throw it away, so the third run is incremental.
    const p = open();
    await p.check("online");
    assert.deepEqual(p.pourModes, ["full"], "first run is cold");
    nudge("t15");
    const [r] = await p.overtaken("online", () => nudge("t16"), "online");
    assert.deepEqual(p.pourModes, ["full", "full", "incremental"], "the index build completes and the next edit is incremental");
    assert.deepEqual(found(r), await fresh());
    p.client.close();
  }
  { // DFM runs on the lasting board worker: one crash retries automatically; two crashes fail with plain words.
    const c = open({id: "drc", name: "design rule worker", says: "Design rule checks stopped working."});
    let crashes = 1;
    c.started = () => { if (crashes-- > 0) c.crash("raw internal failure"); };
    const retried = await c.check("dfm");
    assert.ok(retried?.result && c.starts === 2, "a single DFM crash restarts and answers");
    crashes = 2;
    await assert.rejects(c.check("dfm"), e => e.code === "service-failed" && e.message.startsWith("A design rule check of "));
    c.client.close();
  }
  console.log("drc-worker-cancel: a cancelled check ends at its next step, and the next one finds what a new worker finds");
});
