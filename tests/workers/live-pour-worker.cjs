"use strict";
if (!globalThis.process?.versions?.node) return; // Worker threads are unavailable in the JSC test shim.
const assert = require("node:assert/strict");
const {Worker} = require("node:worker_threads");
const {readFileSync} = require("node:fs");
const {resolve} = require("node:path");
const app = process.argv[2] ? resolve(process.argv[2],"app") : resolve(__dirname,"../../app");
const {appFileFrom} = require("../support/app-source-paths.cjs");
const packedMirror = require("../support/packed-mirror.cjs");
const {nativeRoundTrip} = require(resolve(app,"../tests/support/native-cad.cjs"));
const source = readFileSync(resolve(app,"translator-worker-modules.js"),"utf8");
new Function(source)();
for (const file of [...WaffleTranslatorWorkerModules["polygon-pour"], "viastack.js", "rooms.js", "dfa.js", "project-session.js", "undo-store.js", "finding-table.js", "live-pour-client.js", "diagnostics.js",
  "zip.js", "fab-outputs.js"])
  require(appFileFrom(app,file));
const {page: drive, listeners: hearing} = require("../support/follow.cjs"), page = drive({runs: true});

// POUR_SOLVERS=1 (tests/workers/live-pour-solvers.cjs): the refill worker gets nested workers, so it
// hands its solves to solve workers as it does in a browser (live-pour-worker.js solverPool,
// polygon-pour.js repourParallel and stickySolveSource).
// The Rust/WebAssembly core comes as in the editor: the page has none until a live refill asks for it
// (WaffleLazy.engine). Here it is withheld from the first refill (engineComes), whose worker runs on.
const withSolvers = process.env.POUR_SOLVERS === "1";
let engineComes = false, enginesLoaded = 0;
if (withSolvers) globalThis.WaffleLazy = {engine:() => !engineComes || globalThis.WaffleEngine ? null :
  async () => { enginesLoaded++; require(resolve(app,"engine-core.js")); }};
const bootstrap = `
  const {parentPort, workerData:{app, solvers}, Worker:Thread} = require("node:worker_threads");
  const {readFileSync} = require("node:fs");
  const {resolve} = require("node:path");
  if (solvers) {
    const sources = new Map(), loud = require(resolve(app, "../tests/support/loud-rings.cjs"));
    globalThis.Blob = class { constructor(parts) { this.text = parts.join(""); } };
    URL.createObjectURL = blob => { const id = "blob:test/" + sources.size; sources.set(id, blob.text); return id; };
    globalThis.Worker = class {
      constructor(url) {
        const shim = 'const {parentPort} = require("node:worker_threads"); globalThis.postMessage = (data, transfer) => parentPort.postMessage(data, transfer); globalThis.onmessage = null;';
        const w = this.w = new Thread(shim + sources.get(url) + ';parentPort.on("message", data => globalThis.onmessage({data}));', {eval:true});
        w.on("message", data => this.onmessage?.({data:{...data, result:loud(data.result)}}));
        w.on("error", e => this.onerror?.(e));
        parentPort.postMessage({type:"test-solver-started"});
      }
      postMessage(data, transfer) { this.w.postMessage(data, transfer); }
      terminate() { return this.w.terminate(); }
    };
    Object.defineProperty(globalThis, "navigator", {value:{hardwareConcurrency:8}, configurable:true});
  }
  globalThis.importScripts = (...files) => {
    for (const file of files) new Function("require", "module", readFileSync(resolve(app,"packages","pcb-pours",file),"utf8"))();
  };
  globalThis.postMessage = data => parentPort.postMessage(data);
  importScripts("live-pour-worker.js");
  parentPort.on("message", data => globalThis.onmessage({data}));
`;
const G = globalThis, P = WafflePolygonPour, U = WaffleUndoStore, J = WaffleJournal;
G.document = {baseURI:"https://waffle.test/app/index.html"};
G.Worker = Worker;
let workers = 0, holdResult = false, held = null, releaseHeld = null, requests = 0, releases = 0, crashNext = false, crashCount = 0, solversStarted = 0;
// A stand-in for the tile worker, on this thread. Its replies can be held.
let heldTiles = null, tileWorkers = 0;
function tileWorker(source) {
  assert.ok(source.includes("const PourTiles="), "only the tile worker starts from its source here");
  const T = P.tiles.engine();
  let over = false;
  tileWorkers++;
  return {
    postMessage(m) {
      const reply = r => {
        const send = () => {if (!over) this.onmessage?.({data:r.msg});};
        if (heldTiles && m.id != null) heldTiles.push(send); else setTimeout(send, 0);
      };
      reply(P.tiles.message(T, m, reply));
    },
    terminate() {over = true;tileWorkers--;}
  };
}
G.WaffleWorkerPool = {blobWorker:tileWorker, runs:async () => true, start: file => WaffleWorkerPool.script(file), script(name) {
  assert.equal(name, "packages/pcb-pours/live-pour-worker.js");
  workers++;
  const w = packedMirror.thread(bootstrap, {workerData:{app, solvers:withSolvers}});
  const client = {
    postMessage(data) {
      if (data.type === "refill") {
        requests++;
        if (crashNext || crashCount > 0) {
          if (crashCount > 0) crashCount--; else crashNext = false;
          setImmediate(() => client.onerror?.({message:"deliberate worker crash"}));
          return;
        }
      }
      if (data.type === "release") releases++;
      w.postMessage(data);
    },
    terminate() {return w.terminate();}
  };
  w.on("message", data => {
    if (data.type === "test-solver-started") { solversStarted++; return; }
    if (data.type === "result" && holdResult && !held) {
      held = () => client.onmessage?.({data});
      return;
    }
    if (data.type === "regions" && held && releaseHeld) {
      const release = held; held = null; releaseHeld = null; release();
    }
    client.onmessage?.({data});
  });
  w.on("error", e => client.onerror?.(e));
  return client;
}};

const wait = (ms = 2) => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, label) {
  for (let i = 0; i < 2500 && !predicate(); i++) await wait();
  assert.ok(predicate(), label);
}
const rect = (x, y, X, Y) => [[x,y],[X,y],[X,Y],[x,Y]];
const project = Waffle.project("Live pour worker");
const board = project.documents.find(d => d.kind === "pcb");
const defs = new Map(project.library.map(d => [d.id, d]));
const track = {id:"track",kind:"track",layer:"Top",net:"SIG",width:.2,points:[[3,5],[30,5]]};
board.outline = rect(0,0,40,30);
board.items.push(track, {id:"anchor",kind:"via",layer:"Multi",net:"GND",x:5,y:10,diameter:.65,drill:.3});
board.items.push(P.make(rect(1,1,39,29), {id:"top",net:"GND",layer:"Top"}));
board.items.push(P.make(rect(3,2,36,24), {id:"second",net:"SIG",layer:"Top",pourIndex:1}));
board.items.push(P.make(rect(1,1,39,29), {id:"bottom",net:"GND",layer:"Bottom"}));
WaffleSignals.attach(project);
P.apply(board, defs, {project,reuse:false});

let activeDoc = board, hand = null;
let revision = 0, commits = 0, messages = [], previous = [], future = [], firstAcceptedCopper;
const emit = source => {revision++;for (const fn of listeners) fn({source});};
const listeners = new Set(), viewers = new Set(), drops = new Set();
const host = {
  project:() => project, doc:() => activeDoc, defs:() => defs, revision:() => revision,
  on(name, fn) {({change:listeners,document:viewers,"move-end":drops})[name]?.add(fn);}, onEdit(f, o) { return this.on("change", f, o); },
  drag:() => hand,
  show(doc) {activeDoc = doc;for (const fn of viewers) fn();},
  info(message) {messages.push(message);},
  edit(fn) {
    U.checkpoint(previous,future,U.mark(project));fn();J.record(project);emit();
  },
  derive(fn) {
    fn();
    firstAcceptedCopper ??= structuredClone(board.pcbDrawing.pours);
    J.record(project);commits++;emit("pours");
  },
  undo() {
    assert.ok(U.jump(previous,future,U.mark(project),-1));
    assert.equal(J.root(),project);
    emit("undo");
  },
  redo() {
    assert.ok(U.jump(previous,future,U.mark(project),1));
    assert.equal(J.root(),project);
    emit("undo");
  }
};
const height = () => board.items.find(row => row.id === "track").points[0][1];
const move = y => host.edit(() => {
  const row = board.items.find(row => row.id === "track");
  row.points[0][1] = row.points[1][1] = y;
});
function covers(rings, x, y) {
  return rings.reduce((inside, ring) =>
    P._internal.core.pointInRing(x, y, ring) === 1 ? !inside : inside, false);
}
function previewCopper(regions, polygon, x, y) {
  const onPour = regions.filter(r => r.polygon === polygon);
  const patch = onPour.find(r => r.patch)?.patch;
  if (patch?.rects.some(([l, t, r, b]) => x > l && x < r && y > t && y < b))
    return covers([...patch.tiles.values()].flat(), x, y);
  return onPour.some(r => !r.patch && covers(P.rings(r), x, y));
}
// The board cut at each x of `at`; the region that holds (20, 15), the middle one of three, gets a flex stack that
// holds Bottom alone.
const RF = WaffleRigidFlex, S = WaffleStackup;
const assignMiddle = stack => RF.assignStack(board, RF.regionsResolved(board).regionAt([20,15]).id, stack);
function splitRegions(at = [15,25]) {
  const s = S.preset(2), copper = s.layers.filter(S.isCopper);
  delete s.derived;
  s.substacks = [{id:"flex", name:"Flex", flex:true, layers:S.flexLayers(["Bottom"], copper)}];
  board.stackup = JSON.parse(JSON.stringify(s));
  for (const x of at) assert.ok(RF.splitRegion(board, {a:[x,0],b:[x,30]}).ok);
  assignMiddle("flex");
}
// A board drawn around x = 0, without Top right of x = -10. mirrorBorder moves that border to x = 10.
const splitAroundZero = () => { board.outline = rect(-40,0,40,30); splitRegions([-10]); };
const mirrorBorder = () => { for (const g of board.stackup.regions) for (const q of g.points) if (q[0] === -10) q[0] = 10; S.touch(board); };
// The stored copper of the pour "top" holds the point (x, 28).
const holds = x => board.pcbDrawing.pours.some(r => r.polygon === "top" && covers(P.rings(r), x, 28));
function exact(label, fabrication) {
  const copy = JSON.parse(JSON.stringify(project)), expected = copy.documents.find(d => d.kind === "pcb");
  WaffleSignals.attach(copy);
  // The full repour runs on the JS core: the engine's copper must be the same.
  const engine = globalThis.WaffleEngine;
  delete globalThis.WaffleEngine;
  try { P.apply(expected, defs, {project:copy,reuse:false}); } finally { if (engine) globalThis.WaffleEngine = engine; }
  assert.deepEqual(board.pcbDrawing.pours, expected.pcbDrawing.pours, label);
  assert.deepEqual(board.pcbDrawing.pourSignatures, expected.pcbDrawing.pourSignatures, label + " signatures");
  assert.deepEqual(P.stale(board,defs,{project}), [], label + " freshness");
  if (fabrication) {
    assert.equal(board.sourcePourSignature, expected.sourcePourSignature, label + " saved board stamp");
    const copper = (p, d) => WaffleFabOutputs.build(p, d, {date:new Date("2025-01-01T00:00:00Z")}).files
      .filter(file => /\.(GTL|GBL)$/.test(file.name)).map(file => file.content);
    const reference = copper(copy, expected);
    assert.equal(reference.length, 2, label + " plots both outer layers");
    assert.deepEqual(copper(project, board), reference, label + " plotted copper");
  }
}
async function settle(label, fabrication) {
  const out = await P.settle(board, defs, {project});
  assert.equal(out.state, "current", label);
  assert.ok(!P.live.busy,label);
  exact(label, fabrication);
}

async function main() {
  const recording = WaffleDiagnostics.startPerformance();
  P.live.setMode("live");WaffleFollowHost.attach(host); P.live.attach(host);
  assert.equal(workers,0,"Attaching does not start the worker");
  move(6);
  await settle("first worker fill");
  assert.equal(workers,1);
  assert.equal(P.live.last.transport.mode,"snapshot");
  assert.equal(P.live.last.transport.rows,board.items.length + 3);
  assert.equal(commits,1);
  assert.deepEqual(firstAcceptedCopper,board.pcbDrawing.pours,"the first accepted reply stores the exact edited copper");
  assert.equal(solversStarted,0,"without the engine the refill worker solves the pours itself");

  await until(() => P.tiles.state, "an ordinary exact fill prepares the display tiles in idle time");
  const settledCopper = board.pcbDrawing.pours;
  engineComes = true;
  if (withSolvers) {
    const asked = requests;
    host.edit(() => { board.title = "Current copper"; });
    await until(() => requests > asked && !P.live.busy, "a refill with nothing stale");
    assert.equal(enginesLoaded,0,"loads no engine");
    await until(() => P.tiles.state && !P.tiles.busy, "the tiles stay ready");
  }
  holdResult = true;
  move(7);
  await until(() => held && P.displayPours(board).some(r => r.patch), "a journal edit shows the new copper before the exact reply");
  const preview = P.displayPours(board);
  assert.equal(board.pcbDrawing.pours, settledCopper, "the preview leaves the exact copper untouched");
  assert.equal(P.outputCopper(board,defs,{project,solve:false}).state,"pending","fabrication waits for exact copper");
  const fresh = P.repourAll(board,defs,{project,reuse:false}).regions;
  let changed = 0;
  for (const polygon of ["top","second"]) {
    const patch = preview.find(r => r.polygon === polygon && r.patch)?.patch;
    assert.ok(patch, `the edit previews ${polygon}`);
    const {gx0, TS, S, ox, cols} = patch.grid;
    const samples = [];
    for (let x = 3.131; x < 29.9; x += .37) samples.push(x);
    for (let col = 1; col < cols; col++) {
      const seam = (gx0 + col * TS) / S + ox;
      if (seam > 4 && seam < 28) samples.push(seam - .013, seam + .013);
    }
    let thisPour = 0;
    for (const y of [5.73, 6.09, 6.89, 7.07, 7.29]) for (const x of samples) {
      const next = previewCopper(fresh,polygon,x,y);
      assert.equal(previewCopper(preview,polygon,x,y),next,`preview at ${x}, ${y}, ${polygon}`);
      if (next !== previewCopper(settledCopper,polygon,x,y)) thisPour++;
    }
    assert.ok(thisPour,`the edit changes ${polygon} across multiple tiles`);
    changed += thisPour;
  }
  assert.ok(changed > 30,"the preview comparison includes changed copper");
  const saving = P.live.pendingSave(board);
  assert.ok(saving,"save waits while a live refill is pending");
  activeDoc = project.documents.find(d => d.kind === "schematic");
  assert.equal(P.live.pendingSave(undefined,[activeDoc.id]),null,"a save of another document does not wait");
  assert.equal(P.live.pendingSave(),saving,"Save All uses the same pending board fill after switching tabs");
  assert.ok(!P.displayPours(board).some(r => r.patch),"the preview is confined to the active board");
  holdResult = false;
  const release = held;
  held = null;
  release();
  await saving;
  assert.equal(commits,2,"switching tabs does not cancel the copper that will be saved");
  activeDoc = board;
  await settle("journal fill", true);
  if (withSolvers) {
    assert.equal(workers,1,"the engine came to the refill worker already running");
    assert.ok(solversStarted >= 2,"which then started its solve workers: " + solversStarted);
    const prepared = Object.values(P.live.last.polygons).map(st => st.preparedItems?.full);
    assert.ok(prepared.length && prepared.every(full => full === "first"), "and prepared the pours in full: " + prepared);
  }
  assert.equal(P.live.last.transport.mode,"journal");
  assert.equal(P.live.last.transport.rows,withSolvers ? 0 : 1,"the in-place point edit sends one row, once: before the engine has loaded, with the request that found the pours stale");
  assert.equal(commits,2);
  const good = board.pcbDrawing.pours;

  await P.tiles.rebuild();
  holdResult = true;
  move(8);
  await until(() => held && P.displayPours(board).some(r=>r.patch), "an older edit has a visible preview and a held exact reply");
  const beforeBurst = requests;
  for (const y of [9,10,11]) move(y);
  host.undo();
  assert.equal(height(),10);
  assert.ok(!P.displayPours(board).some(r=>r.patch),"Undo immediately hides the superseded preview");
  assert.equal(board.pcbDrawing.pours,good,"retained last exact copper during edits");
  holdResult = false;releaseHeld = true;
  await settle("undo and delayed reply", true);
  assert.equal(commits,3,"the obsolete reply never committed");
  assert.equal(requests,beforeBurst+1,"burst and undo coalesced");
  assert.equal(future.length,1,"derived copper keeps redo");
  host.redo();
  await settle("redo", true);
  assert.equal(height(),11);

  // Repour All fills every pour itself: the live refill under way stops, none runs beside it, a Save
  // waits for it, and the refill worker keeps its mirror but none of its pours' sessions.
  {
    const before = commits, asked = requests, released = releases, stamp = P.reuse.last;
    holdResult = true;
    move(12);
    await until(() => held, "the edit's live refill has its reply held back");
    const asking = requests;
    assert.ok(asking > asked, "the live refill was asked for");
    const said = [];
    let beside = null;
    const run = P.repour(board, defs, {project}, fn => {beside = requests - asking;host.edit(fn);}, message => said.push(message));
    await until(() => releases > released, "Repour All releases the refill worker's sessions");
    const saving = P.live.pendingSave(board);
    assert.ok(saving, "Save waits while Repour All fills the board");
    holdResult = false;
    held(); held = null;
    await run;
    assert.equal(commits, before, "the stopped live refill commits nothing");
    assert.notEqual(P.reuse.last, stamp);
    assert.equal(P.reuse.last.restarts, 0, "Repour All runs once");
    assert.equal(said.at(-1), "Polygon pours repoured");
    await saving;
    assert.equal(beside, 0, "no live refill ran beside it");
    await settle("Repour All in place of a live refill", true);
    // The next edit fills exactly from the mirror, the released sessions prepared again.
    move(11);
    await settle("the first edit after Repour All", true);
    assert.equal(workers, 1, "the refill worker stays");
    const prepared = Object.values(P.live.last.polygons || {}).map(st => st.preparedItems?.full);
    assert.ok(prepared.length && prepared.every(full => full === "first"), "the refill worker let go of its sessions: " + prepared);
  }

  // A Repour All of every pour that ends without storing its copper (its commit is refused here): a
  // Save waits on it alone, with no live refill under way or due, and the live refill it held back
  // runs when it is over.
  {
    const before = commits;
    holdResult = true;
    move(12);
    await until(() => held, "the edit's live refill has its reply held back");
    let busy = null, saving = null, asked = null;
    // Asked as Repour All begins to fill.
    host.afterWorkspaceGesture = async () => {
      delete host.afterWorkspaceGesture;
      holdResult = false;
      held(); held = null;
      // An edit while Repour All fills the board: its live refill waits.
      move(13);
    };
    await P.repour(board, defs, {project}, () => {busy = P.live.busy;saving = P.live.pendingSave(board);asked = requests;}, () => {});
    assert.equal(busy, false, "no live refill is under way or due while Repour All fills the board");
    assert.ok(saving, "Save waits for Repour All alone");
    assert.equal(commits, before, "the refused Repour All stored nothing");
    await until(() => requests > asked, "the live refill Repour All held back runs once it ends without copper");
    await saving;
    await settle("a Repour All that stored nothing", true);
    move(11);
    await settle("after a Repour All that stored nothing", true);
  }

  // Copper that comes during a drag waits for its end. The drag was cancelled, so it is stored as it came: nothing is
  // solved again.
  {
    const asked = requests, before = commits;
    holdResult = true;
    move(12);
    await until(() => held, "the edit's live refill has its reply held back");
    hand = {before:"snapshot"};
    holdResult = false;
    held(); held = null;
    await wait(30);
    assert.equal(commits, before, "nothing is stored under a drag");
    assert.ok(P.live.pendingSave(board), "and a Save waits for it");
    hand = null;
    for (const fn of drops) fn();
    await until(() => commits > before, "the copper is stored when the drag ends");
    assert.equal(requests, asked + 1, "one request for the edit");
    await settle("a drag cancelled during the refill");
  }

  // An edit told while a sheet is already in view and the board still has its tile sessions, as adding a
  // sheet from the board does: the tile pass has no board to run on, and the board's next edit is poured.
  await P.tiles.rebuild();
  await until(() => P.tiles.state && !P.tiles.busy, "the board has its tile sessions");
  {
    const sheet = project.documents.find(d => d.kind === "schematic");
    host.edit(() => {activeDoc = sheet;sheet.items.push({id:"note",kind:"label",x:1,y:1,text:"N"});});
    host.show(sheet);
    await wait(20);
    host.show(board);
    move(11.1);
    await until(() => P.stale(board,defs,{project}).length === 0, "the refill starts after a sheet was added from the board");
    await settle("the board's first edit after a sheet was added");

    // The refill stops when its board is left, and starts again when the board is back, with no edit between.
    holdResult = true; // (it cannot end before its board is left)
    move(11.3);
    await until(() => held, "the refill is under way");
    host.show(sheet);
    holdResult = false;
    held(); held = null;
    await until(() => !P.live.busy, "the refill stops when its board is left");
    assert.ok(P.stale(board,defs,{project}).length, "and leaves the board stale");
    host.show(board);
    await until(() => P.stale(board,defs,{project}).length === 0, "the refill starts again when the board is back");
    await settle("a board left during its refill");

    host.show(sheet);
    await wait(20);
    move(11.4);
    host.show(board);
    await until(() => P.stale(board,defs,{project}).length === 0, "the refill starts for a board edited under a sheet and shown at once");
    await settle("a board edited while a sheet was shown");

    // The revision moves with no change to the board (a project shown again): its copper is known to be current.
    await until(() => P.tiles.state && !P.tiles.busy, "the board's tiles are ready again");
    globalThis.WaffleNavHost = host;
    try {
      assert.equal(P.inspectCopper(board,defs,{project}).state,"current");
      revision++;
      host.show(board);
      assert.equal(P.live.busy,false,"a board whose copper is current is not sent again");
    } finally { delete globalThis.WaffleNavHost; }
  }

  // Online DRC asks tiles.previewing before it sends an edit to its worker (drc-view.js yields):
  // true from the staged tile preview until its patch has painted.
  await P.tiles.rebuild();
  await until(() => P.tiles.state && !P.tiles.busy, "the display tiles are ready again");
  assert.equal(P.tiles.previewing,false,"a settled board announces no preview");
  {
    const holds = () => WaffleFollow.stats().holds;
    holdResult = true; // (the exact copper, which drops the patch, comes after it)
    move(11.2);
    assert.equal(page.jobs.get("live-pour-tiles")?.rank,"derive","the edit stages its tile preview");
    assert.equal(P.tiles.previewing,true,"a staged tile preview is announced");
    page.jobs.get("live-pour-tiles").run();
    assert.deepEqual(holds().map(h => [h.rank,h.owner]),[["check","pours"]],"the preview holds the checks for its patch");
    assert.equal(P.tiles.previewing,true,"and stays announced while it holds them");
    await until(() => !holds().length && P.displayPours(board).some(r => r.patch), "the patch paints and lets the checks go");
    assert.equal(P.tiles.previewing,false,"a preview that ran and painted is over");
    await until(() => held, "the exact copper follows");
    holdResult = false;
    held(); held = null;
    await settle("staged preview");
    move(11.3);
    assert.equal(P.tiles.previewing,true,"the next edit stages a preview again");
    P.tiles.reset();
    assert.equal(P.tiles.previewing,false,"a tile reset withdraws it");
    await settle("preview withdrawn by a tile reset");
  }

  const scope = WaffleQueryExchange.fromClassic("InRoom('Wide')").scope;
  const normal = WaffleDesignQueryRecord.selector("all");
  const beforeScoped = requests;
  host.edit(() => {
    board.rooms = [{id:"wide",name:"Wide",points:rect(10,8,25,18)}];
    WaffleProjectRules.edit(project, book => {
      const base = book.list.find(r => r.type === "clearance" && WaffleDesignQueryRecord.isAll(r.scope));
      base.priority = 2;
      book.list.push({...base,id:"room-clearance",name:"Wide room",gap:.9,priority:1,scope,scope2:normal});
    });
  });
  move(11.5);
  await settle("typed room rule snapshot");
  assert.equal(requests,beforeScoped+1,"dynamic rules run in the dedicated worker");
  assert.equal(P.live.last.transport.mode,"scoped-snapshot","dynamic rules refresh query anchors and project context");
  move(11.75);
  await settle("room query inputs change on the next edit");
  // An item edit alone travels as rows; the worker gives its project, board and item array new
  // identities so the room query is read again. The copper below must equal a native save's.
  assert.equal(P.live.last.transport.mode,"scoped-journal");
  const scoped = nativeRoundTrip(project), typedBoard = scoped.documents.find(d => d.kind === "pcb");
  assert.deepEqual(P.stale(typedBoard,defs,{project:scoped}),[],"native save keeps typed-rule copper current");
  assert.deepEqual(typedBoard.pcbDrawing.pours.map(r => r.data),board.pcbDrawing.pours.map(r => r.data));
  // The track leaves the room and returns. Each time its clearance follows the room rule in the
  // worker's mirror, whose rows are the ones it held: the copper equals a repour from nothing.
  // The room rule decides the copper only while the track is in the room (checked on a saved copy).
  const ruleMatters = () => {
    const copy = nativeRoundTrip(project), b = copy.documents.find(d => d.kind === "pcb");
    const copper = () => P.repourAll(b,defs,{project:copy,reuse:false}).regions.map(r => r.data).join("|");
    const on = copper();
    WaffleProjectRules.edit(copy, book => { book.list.find(r => r.name === "Wide room").enabled = false; });
    return on !== copper();
  };
  // A via enters the board inside the room, leaves it and returns (the track is wider than the room,
  // so the room rule never names it).
  const via = {id:"room-via",kind:"via",layer:"Multi",net:"SIG",x:15,y:13,diameter:.65,drill:.3};
  const place = fn => host.edit(fn);
  for (const [step,inside] of [[() => board.items.push(via),true],[() => { via.x = 30; },false],[() => { via.x = 16; },true],[() => { via.x = 31; via.y = 20; },false],[() => { via.x = 17; via.y = 12; },true]]) {
    place(step);
    await settle("a via crosses the room's boundary");
    assert.equal(P.live.last.transport.mode,"scoped-journal");
    const fresh = P.repourAll(board,defs,{project,reuse:false});
    assert.deepEqual(board.pcbDrawing.pours.map(r => r.data),fresh.regions.map(r => r.data),"copper with the via at " + via.x + ", " + via.y);
    assert.equal(ruleMatters(),inside,"the room rule decides the copper with the via at " + via.x + ", " + via.y + ": " + inside);
    assert.deepEqual(P.stale(board,defs,{project}),[],"the mirror signs the copper as the editor reads it, the via at " + via.x + ", " + via.y);
  }
  // More vias, in and out of the room, then moved one at a time, some across the room's boundary: the
  // mirror signs each pour from what the unchanged rows gave it last time (their scoped clearance
  // gaps and connect decisions) and reads only the changed rows through the rules. Its signatures
  // must be the ones the editor computes from nothing, and the copper a full repour's.
  {
    const more = [[12,10],[14,16],[20,11],[23,15],[28,10],[30,16],[8,6]].map(([x,y],k) => ({id:"more-via-" + k,kind:"via",layer:"Multi",net:k % 2 ? "SIG" : "GND",x,y,diameter:.65,drill:.3}));
    place(() => board.items.push(...more));
    await settle("more vias");
    // The editor's own signing keeps what it signed too (polygon-pour.js keptSigning): by the undo
    // journal, the rules kit and each item's box at the last pass. Its signatures are the ones a
    // pass from nothing gives. (Every pour here spans the board, so each pass reads them all, row by
    // row; tests/pcb/repour-incremental.cjs has pours an edit does not reach.)
    let keptPasses = 0, mended = 0;
    const check = text => {
      const kept = P._internal.signedKept(board,defs,project);
      assert.ok(kept,"the editor's signing keeps what it signed, " + text);
      assert.deepEqual(kept.signatures,P.polygonSignatures(board,defs,{project}),"kept signatures " + text);
      keptPasses = kept.stats.narrowed;
      assert.deepEqual(P.stale(board,defs,{project}),[],"signatures " + text);
      assert.deepEqual(board.pcbDrawing.pours.map(r => r.data),P.repourAll(board,defs,{project,reuse:false}).regions.map(r => r.data),"copper " + text);
      // How the mirror prepared each pour it refilled: from the changed rows alone (mended), or not at all.
      for (const st of Object.values(P.live.last.polygons || {})) if (st.preparedItems?.mended) mended++;
    };
    // An edit, the refill it starts, and the checks above.
    const step = async (fn, label, text) => { place(fn); await settle(label); check(text); };
    check("with more vias");
    const moves = [[0,29,12],[4,13,12],[2,20.4,11.2],[0,12.5,10.5],[5,21,13],[6,11,9],[3,23.3,15.1],[4,28,10]];
    for (const [k,x,y] of moves) {
      place(() => { more[k].x = x; more[k].y = y; });
      await settle("one of several vias moves");
      assert.equal(P.live.last.transport.mode,"scoped-journal");
      check("after via " + k + " moved to " + x + ", " + y);
    }
    // A moved via gives each pour as many shapes as before: the mirror prepares that row alone and
    // writes it over what the row gave (polygon-pour.js prepareSteps; tests/pcb/pour-mend.cjs).
    assert.ok(mended >= 3 * moves.length - 3,"the mirror mended its pours' preparations: " + mended + " in " + moves.length + " moves");
    // The same with Remove Necks on every pour: island shaping is solved in full each time, and the
    // refill finishes only the copper that changed (the rings the last solution already had come back
    // as the arrays it had). The regions, their true arcs included, must still be a full repour's.
    await step(() => { for (const p of board.items) if (p.kind === "polygon" && !p.cutout) p.neckWidth = .3; }, "Remove Necks on", "with Remove Necks");
    for (const [k,x,y] of [[0,13,10],[2,19,12],[3,22.6,14.2],[5,29,15],[0,13.4,10.2],[2,19,12.5]]) {
      await step(() => { more[k].x = x; more[k].y = y; }, "a via moves beside shaped copper", "with Remove Necks after via " + k + " moved to " + x + ", " + y);
    }
    await step(() => { for (const p of board.items) if (p.kind === "polygon") delete p.neckWidth; }, "Remove Necks off", "without Remove Necks again");
    await step(() => { board.items.splice(board.items.indexOf(more[1]),1); more[3].net = "GND"; }, "a via is deleted and another changes net", "after a deletion and a net change");
    // One job deletes a via and adds another: as many rows as before, most of them at another place
    // in the list. The table of rows the mirror keeps for signing goes by the order of the rows, not
    // their number, so the next edit (a via whose place shifted) is still read as itself. Then a pour
    // becomes a cutout and a pour again: a row that leaves that table and enters it.
    const swap = {id:"swap-via",kind:"via",layer:"Multi",net:"GND",x:25,y:12,diameter:.65,drill:.3};
    await step(() => { board.items.splice(board.items.indexOf(more[0]),1); board.items.push(swap); }, "a via is deleted and another added in one edit", "after a deletion and an addition in one edit");
    await step(() => { more[4].x = 27; more[4].y = 11.5; }, "a via whose place in the list shifted moves", "after a via whose place in the list shifted moved");
    // A field of vias: many rows near each pour, each via moved in place a mended preparation.
    // (Overlays without snap rounding, as here, are patched in the refill worker; a solve worker plans
    // a snap-rounded pour from the places a mend wrote: tests/pcb/pour-mend.cjs, engine-pour.cjs.)
    const field = [];
    for (let i = 0; i < 12; i++) for (let j = 0; j < 8; j++) field.push({id:"field-" + i + "-" + j,kind:"via",layer:"Multi",net:"SIG",x:4.2 + i * 2.7,y:17 + j * 1.4,diameter:.45,drill:.2});
    await step(() => board.items.push(...field), "a field of vias", "with a field of vias");
    for (const [k,dx,dy] of [[5,.3,.1],[40,-.2,.25],[77,.15,-.1],[5,-.3,-.1],[60,.4,0],[40,.2,-.25]]) {
      await step(() => { field[k].x += dx; field[k].y += dy; }, "a via of the field moves", "after field via " + k + " moved by " + dx + ", " + dy);
    }
    // A deleted via comes back by Undo while another is deleted, in one refill: the row returns to
    // its place in the list, so the rows after it shift and the list is as long as before. (Undo
    // brings the earlier copper back too, so the mirror takes the board anew.)
    await step(() => { board.items.splice(board.items.indexOf(more[3]),1); }, "a via is deleted", "after a via was deleted");
    host.undo();
    await step(() => { board.items.splice(board.items.indexOf(more[6]),1); }, "the via returns by Undo and another is deleted", "after Undo of a deletion with another deletion");
    await step(() => { more[4].x = 26.2; more[4].y = 12.2; }, "a via moves after the list shifted", "after a via moved in the shifted list");
    const turned = board.items.find(i => i.kind === "polygon" && !i.cutout && i.id !== "top");
    await step(() => { turned.cutout = true; }, "a pour becomes a cutout", "with a pour turned into a cutout");
    await step(() => { more[5].x = 12; more[5].y = 14; }, "a via moves beside the cutout", "after a via moved beside the cutout");
    await step(() => { delete turned.cutout; }, "the cutout becomes a pour again", "with the pour back");
    await step(() => { more[5].x = 10.5; more[5].y = 9.5; }, "a via moves in the pour that came back", "after a via moved in the pour that came back");
    await step(() => { for (const v of [...more,swap]) if (board.items.includes(v)) board.items.splice(board.items.indexOf(v),1); }, "the vias are deleted", "without the vias");
    assert.ok(keptPasses > 8,"the editor's signing went by the journal: " + keptPasses + " passes");
    // A rule bound to one part, for what lies within 3 mm of it: moving the part changes what the rule
    // gives the vias near where it was and where it is, though they were not edited. The rules kit
    // names them, and both keepers (the mirror's and the editor's) read them again.
    {
      const partDef = {id:"near-def",name:"Anchor",footprint:{pads:[{number:"1",x:0,y:0,w:.6,h:.6,shape:"rect",layer:"Top"}],shapes:[]}};
      const anchor = {id:"near-anchor",kind:"part",def:partDef.id,x:12,y:12,angle:0,ref:"A1",pinNets:{}};
      const near = [[13.2,13],[27,14.5]].map(([x,y],k) => ({id:"near-via-" + k,kind:"via",layer:"Multi",net:"SIG",x,y,diameter:.65,drill:.3}));
      const source = "object near origin of A1 within 3 mm", at = source.indexOf("A1");
      place(() => {
        project.library.push(partDef); defs.set(partDef.id,partDef);
        board.items.push(anchor,...near);
        WaffleProjectRules.edit(project, book => {
          const base = book.list.find(r => r.type === "clearance" && WaffleDesignQueryRecord.isAll(r.scope));
          for (const r of book.list) if (r.type === "clearance") r.priority++;
          book.list.push({...base,id:"near-clearance",name:"Near",gap:.75,priority:1,scope2:normal,
            scope:{languageVersion:1,source,bindings:[{id:"anchor",name:"A1",span:[at,at + 2],target:{scope:"item",docId:board.id,itemId:anchor.id}}]}});
        });
      });
      await settle("a rule for what is near a part");
      check("with a rule for what is near a part");
      const data = () => JSON.stringify(board.pcbDrawing.pours.map(r => r.data));
      const first = data();
      for (const [x,y] of [[26,13.5],[12.4,12.2],[26.5,14],[19,13]]) {
        await step(() => { anchor.x = x; anchor.y = y; }, "the rule's part moves", "with the rule's part at " + x + ", " + y);
      }
      assert.ok(keptPasses >= 4,"the rule's part moved under kept signing: " + keptPasses + " passes");
      assert.notEqual(data(),first,"the rule near the part decides copper");
      place(() => {
        for (const v of [anchor,...near]) board.items.splice(board.items.indexOf(v),1);
        project.library.splice(project.library.indexOf(partDef),1); defs.delete(partDef.id);
        WaffleProjectRules.edit(project, book => {
          book.list.splice(book.list.findIndex(r => r.id === "near-clearance"),1);
          for (const r of book.list) if (r.type === "clearance") r.priority--;
        });
      });
      await settle("the rule and its part are removed");
      check("without the rule near a part");
    }
    // A part with one pad on Top moves over the board. The pour on Bottom is refilled with the others
    // (a pour's signature goes by every part near it), but the part gives it nothing, before or
    // after: its preparation stands and so does its copper, without a solve (prepareSteps,
    // standingPour). The pours on Top read the part. Then a via beside the part: Bottom reads that.
    {
      const smd = {id:"smd-def",name:"Smd",footprint:{pads:[{number:"1",x:0,y:0,w:.8,h:.8,shape:"rect",layer:"Top"}],shapes:[]}};
      const part = {id:"smd-part",kind:"part",def:smd.id,x:9,y:9,angle:0,ref:"S1",pinNets:{}};
      await step(() => { project.library.push(smd); defs.set(smd.id,smd); board.items.push(part); }, "a surface-mount part", "with a surface-mount part");
      const mode = id => P.live.last.polygons[id]?.area?.stage1?.mode;
      let stood = 0;
      for (const [x,y] of [[14,11],[21,13],[27,12],[18,15],[18.4,15.2]]) {
        const before = JSON.stringify(board.pcbDrawing.pours.filter(r => r.polygon === "bottom").map(r => r.data));
        await step(() => { part.x = x; part.y = y; }, "the surface-mount part moves", "with the surface-mount part at " + x + ", " + y);
        assert.notEqual(mode("top"),"stands","the pour on the part's layer reads it, at " + x + ", " + y);
        if (mode("bottom") === "stands") stood++;
        assert.equal(JSON.stringify(board.pcbDrawing.pours.filter(r => r.polygon === "bottom").map(r => r.data)),before,"the part does not change the copper under it");
      }
      assert.ok(stood >= 4,"the pour under a surface-mount part stood: " + stood + " of 5 moves");
      const beside = {id:"smd-via",kind:"via",layer:"Multi",net:"SIG",x:19.6,y:15.2,diameter:.65,drill:.3};
      await step(() => { part.x = 18.6; board.items.push(beside); }, "a via lands while the part moves", "with a via beside the part");
      assert.notEqual(mode("bottom"),"stands","a via through the board is read by the pour under the part");
      await step(() => { part.y = 14.6; }, "the part moves beside the via", "with the part moved beside the via");
      assert.equal(mode("bottom"),"stands","the via stays, the part moves: the pour under it stands again");
      // The earlier pour on Top changes its own clearance. Nothing the later pour prepares from
      // changed, but the copper it clears did: its preparation stands and its copper does not.
      const top = board.items.find(i => i.id === "top"), second = () => JSON.stringify(board.pcbDrawing.pours.filter(r => r.polygon === "second").map(r => r.data));
      const narrow = second();
      await step(() => { top.clearance = .6; }, "the earlier pour's clearance grows", "with a wider clearance on the earlier pour");
      assert.notEqual(mode("second"),"stands","the later pour clears the earlier pour's new copper");
      await step(() => { delete top.clearance; }, "the earlier pour's clearance is as it was", "with the earlier pour's clearance back");
      assert.equal(second(),narrow,"the later pour's copper is back");
      place(() => {
        for (const v of [part,beside]) board.items.splice(board.items.indexOf(v),1);
        project.library.splice(project.library.indexOf(smd),1); defs.delete(smd.id);
      });
      await settle("the surface-mount part and the via are removed");
      check("without the surface-mount part");
    }
  }
  place(() => { board.items.splice(board.items.indexOf(via),1); });
  await settle("the via is deleted");
  assert.deepEqual(board.pcbDrawing.pours.map(r => r.data),P.repourAll(board,defs,{project,reuse:false}).regions.map(r => r.data));

  // What an edit touches beyond the edited objects comes from the rules kit's scope table: the tile
  // preview and the reuse of prepared inputs go by it (scopeTouched: the unedited items, or null for
  // any of them).
  {
    assert.equal(P._internal.narrowScopes(board,defs,project),true,"a room scope can be narrowed");
    const table = P._internal.scopeTable(), row = board.items.find(item => item.id === "track");
    assert.equal(P._internal.scopeTouched(table,board,defs,project,null),null,"the first reading names every object");
    assert.deepEqual(P._internal.scopeTouched(table,board,defs,project,{ids:new Set([row.id]),items:new Map([[row.id,row]])}),[],"a moved track touches no other object");
    assert.equal(P._internal.scopeTouched(table,board,defs,project,null),null,"a change that is not only items names every object");
  }
  // The refill worker stays warm between edits while live pours are on and its board is in view
  // (the client's idle timer asks; tests/checks/drc-worker-mirror.cjs covers the timer).
  assert.equal(P._internal.refillWorkerNeeded(),true,"live pours on a mirrored board keep the refill worker");
  {
    const power = globalThis.WafflePower;
    const setPower = p => { globalThis.WafflePower = p; globalThis.WaffleKernelHost?.provide?.("power", p); };
    setPower({...power, efficient:() => true});
    assert.equal(P._internal.refillWorkerNeeded(),false,"energy saving lets it retire");
    setPower({...power, visible:() => false});
    assert.equal(P._internal.refillWorkerNeeded(),false,"a hidden editor lets it retire");
    setPower(power);
  }

  // The page keeps no reuse book for a board whose pours the worker refills (polygon-pour.js
  // releaseReuse): a Repour All here lets go of it once it commits. Where the page refills the live
  // pours itself, the book is their reuse state and stays.
  host.edit(() => P.apply(board, defs, {project}));
  assert.equal(P.reuse.stats.entries, 0, "a Repour All on the page keeps no reuse book while the worker refills");
  await settle("Repour All on the page");
  // Copper without a pour (an import's artwork) keeps the board on the worker path, and the pours of other nets clear it.
  const artwork = WafflePCBPours.region([rect(10,14,14,18)],"Top","VCC"), refills = requests;
  host.edit(() => { board.pcbDrawing = {...board.pcbDrawing, pours:[artwork, ...board.pcbDrawing.pours]}; });
  await settle("a refill around imported copper", true);
  move(11.5);
  await settle("an edit beside imported copper", true);
  assert.ok(requests >= refills + 2, "the worker made both refills");
  assert.equal(board.pcbDrawing.pours[0], artwork, "the artwork is the region it was");
  host.edit(() => { board.pcbDrawing = {...board.pcbDrawing, pours:board.pcbDrawing.pours.slice(1)}; });
  await settle("a refill without it");
  // Board regions: the middle one lacks Top, so the pours on Top end at its borders. The worker follows the split,
  // a border moved in place, the region's stack, Undo and Redo, and an edit beside a border.
  {
    const asked = requests, before = previous.length;
    assert.ok(holds(10) && holds(20) && holds(35));
    host.edit(splitRegions);
    await settle("a region without the layer", true);
    assert.ok(!holds(20) && holds(10));
    host.edit(() => { for (const g of board.stackup.regions) for (const q of g.points) if (q[0] === 25) q[0] = 30; S.touch(board); });
    assert.ok(P.stale(board,defs,{project}).includes("top"), "a moved border makes the pour stale");
    await settle("a border moved in place", true);
    move(11);
    await settle("a track moved across the borders", true);
    host.edit(() => assignMiddle("main"));
    await settle("the region given the full stack", true);
    assert.ok(holds(20));
    host.undo();
    await settle("undo of the region's stack", true);
    assert.ok(!holds(20));
    host.redo();
    await settle("redo of it", true);
    // A region of a stack the board does not have: said by the refill, once.
    host.edit(() => { board.stackup.regions.find(g => g.points.some(q => q[0] === 40)).stack = "gone"; S.touch(board); });
    await settle("a region of an unknown stack", true);
    move(12);
    await settle("an edit after it", true);
    assert.equal(messages.length, 1);
    assert.match(messages.pop(), /do not cover the board exactly once.*where Top or Bottom is not certain/);
    host.edit(splitAroundZero);
    await settle("a board drawn around x = 0", true);
    assert.ok(!holds(5) && !holds(35));
    host.edit(mirrorBorder);
    await settle("its border moved to the mirrored place", true);
    assert.ok(holds(5) && !holds(35));
    assert.ok(requests > asked && workers === 1, "the worker made the refills");
    while (previous.length > before) host.undo();
    await settle("the board without regions", true);
    assert.equal(board.stackup?.regions, undefined);
  }
  // A cutout just outside the box of the pour "top", whose copper ends at x = 39: the worker keeps the board
  // clearance from it, through a cutout that moves in, an edit beside it, and Undo.
  {
    const asked = requests, before = previous.length, right = x => board.pcbDrawing.pours.some(r => r.polygon === "top" && covers(P.rings(r), x, 20));
    const sides = ring => ring.map((a, i) => ({kind:"line", a, b:ring[(i + 1) % ring.length]}));
    const cut = x => { board.boardShape = {version:1, contour:sides(board.outline), cutouts:[sides(rect(x,18,39.9,22))], sig:WaffleBoardShape.signature(board.outline)}; };
    host.edit(() => { board.items.find(i => i.id === "top").boardClearance = .5; cut(39.6); });
    await settle("a cutout farther than the clearance", true);
    assert.ok(right(38.9));
    host.edit(() => cut(39.2));
    assert.ok(P.stale(board,defs,{project}).includes("top"));
    await settle("a cutout beside the pour", true);
    assert.ok(right(38.6) && !right(38.8));
    move(13);
    await settle("an edit with the cutout there", true);
    assert.ok(!right(38.8));
    host.undo(); host.undo();
    await settle("undo of the cutout", true);
    assert.ok(right(38.9));
    assert.ok(requests > asked && workers === 1, "the worker made the refills");
    while (previous.length > before) host.undo();
    await settle("the board without a cutout", true);
    assert.equal(board.boardShape, undefined);
  }
  P.live.useWorker(false);
  const last = commits;
  move(12);
  await settle("worker-disabled fallback");
  host.edit(() => P.apply(board, defs, {project}));
  assert.equal(P.reuse.stats.entries, board.items.filter(i => i.kind === "polygon").length, "the page's own live refills keep the book");
  await settle("Repour All on the page, no worker");
  assert.equal(workers,1);
  assert.equal(commits,last+1);

  P.live.useWorker(true);
  crashNext = true;
  host.edit(() => WaffleProjectRules.edit(project, book => {
    book.list = book.list.filter(r => r.id !== "room-clearance");
  }));
  move(12.5);
  const crashSave = P.live.pendingSave();
  assert.ok(crashSave,"save waits for the requested work even if the worker stops");
  await crashSave;
  assert.equal(crashNext,false,"the scheduled worker was crashed");
  await settle("a refill in a new worker after a crash");
  const reopened = nativeRoundTrip(project), saved = reopened.documents.find(d => d.kind === "pcb");
  assert.deepEqual(P.stale(saved,defs,{project:reopened}),[],"native round-trip retains fresh copper after recovery");
  assert.deepEqual(saved.pcbDrawing.pours.map(r => r.data),board.pcbDrawing.pours.map(r => r.data));
  assert.deepEqual(messages,[]);
  recording.stop();
  const rows = WaffleDiagnostics.performanceSnapshot().rows;
  const counts = operation => rows.find(row => row.component === "pours" && row.operation === operation).counts;
  const remote = counts("request");
  assert.ok(remote.ready === remote.completed && remote.completed >= 3, "accepted worker replies terminate once");
  assert.ok(remote.cancelled >= 1 && remote.failed === 1, "an obsolete reply and a crashed worker have distinct outcomes");
  assert.equal(counts("publish").completed, commits, "only actual derived copper publications are recorded");
  assert.ok(!rows.some(row => row.component === "pours" && row.operation === "fallback"), "a lost worker moves no refill onto the page");
  assert.equal(counts("build").completed, 2, "a deliberately disabled worker uses the ordinary local path (the edit and the Repour All after it)");
  // Repour All reuses the copper of a pour whose inputs stand (polygon-pour.js reuseKey). A region that gets
  // another stack in the same edit leaves only Bottom, which both stacks hold, as it was.
  P.live.useWorker(false);
  host.edit(splitRegions);
  const reused = change => {
    const before = P.reuse.stats.inputHits;
    host.edit(() => { change?.(); P.apply(board, defs, {project}); });
    return P.reuse.stats.inputHits - before;
  };
  for (const stack of ["main","flex"]) {
    reused();
    assert.equal(reused(), 3, "with nothing changed every pour is reused");
    assert.equal(holds(20), stack === "flex");
    const hits = reused(() => assignMiddle(stack));
    assert.equal(holds(20), stack === "main", "the middle region has the stack " + stack);
    exact("Repour All after the region got the stack " + stack, true);
    assert.equal(hits, 1, "Bottom alone is reused");
  }
  // The preview tiles hold what the regions left of each pour: a region's other stack drops them.
  await until(() => P.tiles.state && !P.tiles.busy, "the tiles are ready");
  const tiles = P.tiles.state;
  host.edit(() => assignMiddle("main"));
  await settle("the page's own refill after the region got the full stack", true);
  await until(() => P.tiles.state && !P.tiles.busy, "the tiles are ready again");
  assert.notEqual(P.tiles.state, tiles, "the tiles are built for the regions as they are");
  host.edit(splitAroundZero);
  await settle("the page's own refill of a board drawn around x = 0", true);
  await until(() => P.tiles.state && P.tiles.state !== tiles && !P.tiles.busy, "the tiles of that board are ready");
  const around = P.tiles.state;
  host.edit(mirrorBorder);
  await settle("the page's own refill after its border moved to the mirrored place", true);
  await until(() => P.tiles.state && !P.tiles.busy, "the tiles are ready once more");
  assert.notEqual(P.tiles.state, around, "the tiles are built for the mirrored border too");
  P.live.useWorker(true);
  console.log("live pour mirror: cold and one-row refill, cancelled reply, undo/redo, scoped save, crash recovery, fresh output and native copper");
}
async function dormantScope() {
  P.live.reset();
  U.reset();
  for (const name of ["format-2-closure","import-sidecars","project-archive","browser-project","folder-project-engine","folder-project"])
    require(appFileFrom(app,name+".js"));
  const root = Waffle.project("Hydrate linked copper sources");
  const pcb = root.documents.find(d => d.kind==="pcb"), sheet = root.documents.find(d => d.kind==="schematic");
  const unrelated= Waffle.sheet("pcb","Unrelated Board");
  root.documents.push(unrelated);
  pcb.outline=rect(0,0,40,30);
  pcb.items.push({...track,id:"tagged-track",net:"FOREIGN",points:[[3,5],[30,5]]},
    P.make(rect(1,1,39,29),{id:"checked-fill",removeDeadCopper:false,net:"GND",layer:"Top"}));
  sheet.items.push({id:"tag-author",kind:"netlabel",x:0,y:0,text:"FOREIGN",tags:["Wide"]});
  WaffleProjectRules.edit(root, book => {
    const Q=WaffleDesignQueryRecord, base=book.list.find(r=>r.type==="clearance"&&Q.isAll(r.scope));
    base.priority=2;
    book.list.push({...base,id:"net-tag-clearance",name:"Tagged Clearance",gap:1.5,priority:1,
      scope:Q.create("track in tag Wide"),scope2:Q.selector("all")});
  });
  WaffleSignals.attach(root);
  P.apply(pcb,new Map(),{project:root,reuse:false});
  const codec=WaffleFormat2, records=WaffleFormat2Model.fromEditor(root,{entryDocument:pcb.id});
  const paths=new Map(records.files.map(({path,file})=>[path,codec.serialize(file)]));
  const storage=WaffleBrowserProject.create(records.manifestPath,paths), reads=[];
  const native={...storage.host,folderRead(request) {
    reads.push(...request.paths);
    return storage.host.folderRead(request);
  }};
  const engine=WaffleFolderProjectEngine.create();
  const session=await WaffleFolderProject.open(storage,{host:native,workerFactory:()=>({
    run:(op,message,read,readBatch)=>engine.run({op,...message,read,readBatch}),close(){}
  })});
  try {
    assert.equal(session.ownerReady(sheet.id),false,"opening the PCB leaves the sibling dormant");
    assert.equal(session.ownerReady(unrelated.id),false,"opening the PCB leaves unrelated boards dormant");
    const liveProject=session.project,d=session.loadedDocument(pcb.id), map=new Map(liveProject.library.map(row=>[row.id,row]));
    const fns=hearing();let rev=0, derived=0;
    const H={project:()=>liveProject,doc:()=>d,defs:()=>map,revision:()=>rev,folderProject:()=>session,
      on:fns.on,onEdit(f, o) { return this.on("change", f, o); },derive(fn){fn();J.record(liveProject);rev++;derived++;}};
    P.live.setMode("live");WaffleFollowHost.attach(H); P.live.attach(H);
    U.mark(liveProject);
    d.items[0].points[0][1]+=1;d.items[0].points[1][1]+=1;J.record(liveProject);rev++;fns.get("change")({});
    const beforeRequests=requests, oldCopper=d.pcbDrawing.pours;
    await until(()=>!P.live.busy,"incomplete scope waits for a real folder dependency");
    assert.equal(requests,beforeRequests);
    assert.equal(d.pcbDrawing.pours,oldCopper,"no partial-project copper is committed");
    assert.equal(session.ownerReady(sheet.id),false,"a live request never opens a sibling");
    assert.equal(P.live.pendingSave(d),null,"an ordinary save can persist the edit without waiting for a dormant sheet");
    session.record([{id:d.id,kind:"pcb",put:[JSON.stringify(d.items[0])]}]);
    assert.equal((await session.save({documentId:d.id})).saved,true);
    assert.equal(session.ownerReady(sheet.id),false,"saving leaves the sheet dormant");
    assert.equal(d.pcbDrawing.pours,oldCopper,"saving retains the old physical basis");
    const {lease}=await native.folderReadLease({grant:storage.grant});
    let savedBoard;
    try {
      const path=session.getDocumentRef(d.id).path;
      const {files:[file]}=await native.folderRead({grant:storage.grant,lease,paths:[path]});
      savedBoard=WaffleFormat2Model.document(codec.parse(file.bytes));
    } finally {await native.folderRelease({grant:storage.grant,lease});}
    assert.equal(savedBoard.items[0].points[0][1],6,"the normal save persists the authored track edit");
    assert.deepEqual(savedBoard.pcbDrawing.pours.map(r=>r.data),oldCopper.map(r=>r.data));
    const inspected={...root,documents:root.documents.map(row=>row===pcb?savedBoard:row)};
    WaffleSignals.attach(inspected);
    assert.deepEqual(P.stale(savedBoard,map,{project:inspected}),["checked-fill"],"a reopen cannot certify incomplete copper");
    assert.equal((await P.settle(d,map,{project:liveProject})).state,"current","the explicit output preflight hydrates the relevant source");
    assert.equal(session.ownerReady(sheet.id),true);
    await until(()=>derived===1&&!P.live.busy,"hydrating the dependency wakes the exact worker");
    assert.equal(requests,beforeRequests+1);
    assert.equal(session.ownerReady(unrelated.id),false,"the unrelated board never opens");
    const full=P.repourAll(d,map,{project:liveProject,reuse:false});
    assert.deepEqual(d.pcbDrawing.pours,full.regions,"loaded sibling produces authoritative copper");
    assert.deepEqual(P.stale(d,map,{project:liveProject}),[]);
    assert.ok(reads.length>0,"a real native folder file graph was read");
    console.log("lazy native project: held dependent refill, then exact copper after loading only its source sheet");
  } finally {P.live.reset();await session.close();}
}
async function interruptedRefill(mode) {
  P.live.reset();
  U.reset();
  const project = Waffle.project("Interrupted dependency solve"), doc = project.documents.find(d => d.kind === "pcb");
  const defs = new Map(), wanted = ["early", "direct", "tail"], seen = [], persisted = [];
  const add = (id, net, i, ...bounds) => P.make(rect(...bounds), {
    id, net, layer:"Top", pourIndex:i, removeDeadCopper:false, connectStyle:"relief", reliefAirGap:.12, clearance:.23
  });
  doc.outline = rect(0,0,92,40);
  doc.items = [{id:"land",kind:"pad",net:"GROUND",layer:"Top",shape:"rect",x:41.7,y:19,w:2.6,h:2.6},
    add("early","GROUND",0,2,2,42,34),add("direct","SUPPLY",1,15,8,58,31),
    add("tail","CONTROL",2,43.3,4,69,33),add("independent","ISOLATED",3,75,4,89,33)];
  WaffleSignals.attach(project);
  P.apply(doc,defs,{project,reuse:false});
  const retained = doc.pcbDrawing.pours, told = hearing();
  const outline = () => doc.items.find(i => i.id === "early");
  let rev = 0;
  const change = source => {J.record(project);rev++;told.get("change")?.({source});};
  const H = {
    project:() => project, doc:() => doc, defs:() => defs, revision:() => rev,
    on:told.on,
    onEdit(f, o) { return this.on("change", f, o); },
    derive(fn, options) {
      fn();
      seen.push(globalThis.WaffleCopper.unverified(doc.pcbDrawing));
      if (options?.persistDerived) persisted.push(seen.at(-1));
      change("pours");
    }
  };
  const previousPower = G.WafflePower;
  let visible = true;
  const power = hearing();
  if (mode === "occluded") {
    G.WafflePower = {
      visible:() => visible, efficient:() => false, onChange(fn) { return power.on("change", fn); }
    };
    G.WaffleKernelHost?.provide?.("power", G.WafflePower);
  }
  U.mark(project);
  P.live.setMode("live");
  WaffleFollowHost.attach(H); P.live.attach(H);
  P.live.useWorker(true);
  const setTimeoutOriginal = globalThis.setTimeout;
  const recording = WaffleDiagnostics.startPerformance();
  let fireTimeout;
  try {
    // Capture the production watchdog and fire it after retaining the worker reply.
    globalThis.setTimeout = (fn,ms,...args) => {
      if (ms === 120000) fireTimeout = fn;
      return setTimeoutOriginal(fn,ms,...args);
    };
    holdResult = true;
    outline().reliefAirGap = .85;
    change();
    const save = P.live.pendingSave(doc);
    assert.ok(save,"Save waits before the worker interruption is reported");
    await until(() => held,"the worker reply reached the transport hold");
    if (mode === "timeout") {
      assert.ok(fireTimeout,"the real client installed its watchdog");
      fireTimeout();
    } else if (mode === "manual") P.live.setMode("manual");
    else {visible = false;power.get("change")({visible});}
    await save;
    const rows = WaffleDiagnostics.performanceSnapshot().rows;
    const counts = rows.find(row => row.component === "pours" && row.operation === "request").counts;
    assert.equal(counts.started, 1);
    assert.equal(counts.ready, 0, "the held worker reply has not reached the client");
    assert.equal(counts.failed, mode === "timeout" ? 1 : 0);
    assert.equal(counts.cancelled, mode === "timeout" ? 0 : 1);
    assert.ok(!rows.some(row => row.component === "pours" && row.operation === "publish"));
    assert.deepEqual(seen,[wanted],"the interruption publishes only stale metadata");
    assert.deepEqual(persisted,[wanted],"the interruption opts in to native folder persistence");
    assert.equal(doc.pcbDrawing.pours,retained);
    assert.deepEqual(P.stale(doc,defs,{project}),wanted);
    if (mode === "timeout") assert.match(P.stateOf(doc,defs).failed,/worker stopped responding/);
    else {
      assert.equal(P.stateOf(doc,defs).failed,null);
      assert.deepEqual(P.failures(doc),{});
    }
    const saved = nativeRoundTrip(project), board = saved.documents.find(d => d.id === doc.id);
    assert.deepEqual(P.stale(board,defs,{project:saved}),wanted);
    assert.deepEqual(board.items.filter(i=>i.copperBasis).map(i=>i.id),["independent"]);
    assert.deepEqual(P.outputCopper(board,defs,{project:saved}).filled,wanted);
    const late = held;
    held = null;
    holdResult = false;
    if (mode === "timeout") {
      doc.name = "Same copper inputs";
      change();
      await until(() => !P.live.busy,"the same-input check settles without another publication");
      assert.deepEqual(seen,[wanted]);
      outline().reliefAirGap = .95;
      change();
      const out = await P.settle(doc,defs,{project});
      assert.equal(out.state,"current");
    } else {
      if (mode === "manual") P.live.setMode("live");
      else {visible = true;power.get("change")({visible});}
      await until(() => !P.live.busy && !P.stale(doc,defs,{project}).length,"resuming live refill settles the saved revision");
      assert.equal(outline().reliefAirGap,.85,"resume takes no authored edit");
    }
    const beforeLate = rev;
    late();
    assert.equal(rev,beforeLate,"an obsolete reply cannot publish after recovery");
    assert.deepEqual(doc.pcbDrawing.pours,P.repourAll(doc,defs,{project,reuse:false}).regions);
    assert.equal(globalThis.WaffleCopper.unverified(doc.pcbDrawing),undefined);
    assert.deepEqual(persisted,[wanted],"ordinary live copper stays derived");
    console.log("interrupted worker ("+mode+"): pending Save records stale dependencies and recovery refills exactly");
  } finally {
    recording.stop();
    globalThis.setTimeout = setTimeoutOriginal;
    held = null;
    holdResult = false;
    P.live.reset();
    if (mode === "occluded") { G.WafflePower = previousPower; G.WaffleKernelHost?.provide?.("power", previousPower); }
  }
}
async function rejectedResult() {
  const saved = G.WaffleWorkerPool, capture = WaffleDiagnostics.startPerformance();
  const transport = {postMessage(data) {
    if (data.type === "refill") queueMicrotask(() => transport.onmessage({data:{id:data.id,type:"result",error:"invalid pour"}}));
  }, terminate() {}};
  G.WaffleWorkerPool = {start:() => transport};
  const client = WaffleLivePourClient.create();
  try {
    await assert.rejects(client.refill(board,defs,project,J,new Map(),{},()=>true),/invalid pour/);
    const {counts} = WaffleDiagnostics.performanceSnapshot().rows.find(row=>row.component==="pours"&&row.operation==="request");
    assert.deepEqual([counts.started,counts.ready,counts.failed],[1,0,1],"a rejected worker reply publishes no ready result");
  } finally {
    client.close();
    G.WaffleWorkerPool = saved;
    capture.stop();
  }
}

// Text on copper: the worker clears the ink the editor plots, whatever the edit that changed what the text shows, and
// letters a leading backslash as the editor's preference has it.
async function copperText() {
  P.live.reset();U.reset();
  const project = Waffle.project("Text on copper"), doc = project.documents.find(d => d.kind === "pcb"), defs = new Map(), told = hearing();
  const find = id => doc.items.find(i => i.id === id), text = (id, y, text) => ({id, kind:"label", layer:"Top", x:4, y, angle:0, size:2, text});
  doc.outline = rect(0,0,60,40);
  doc.items = [P.make(rect(1,1,59,39),{id:"pour",net:"GND",layer:"Top",clearance:.3}), text("shows",8,"=C1.Value"), text("bar",16,"\\RESET"),
    {id:"cap",kind:"part",def:"none",ref:"C1",value:"1u",x:50,y:30,angle:0,layer:"Top",pinNets:{}}, {id:"via",kind:"via",layer:"Multi",net:"GND",x:30,y:30,diameter:.8,drill:.4}];
  WaffleSignals.attach(project);P.apply(doc,defs,{project,reuse:false});
  let rev = 0, fills = 0;
  const change = source => {J.record(project);rev++;told.get("change")?.({source});};
  const before = requests, single = WaffleSchAppearance.singleNegation();
  U.mark(project);P.live.setMode("live");
  const H = {project:() => project, doc:() => doc, defs:() => defs, revision:() => rev, on:told.on,
    onEdit(f, o) {return this.on("change",f,o);}, derive(fn) {fn();fills++;change("pours");}};
  WaffleFollowHost.attach(H); P.live.attach(H);
  try {
    for (const [what, edit] of [["a value another part's text shows", () => {find("cap").value = "4.7u/25V";}], ["the text's own size", () => {find("shows").size = 2.5;}],
      ["no single backslash negation", () => {WaffleSchAppearance.singleNegation(false,true);find("bar").x += .5;}]]) {
      const had = fills;
      edit();change();
      assert.equal((await P.settle(doc,defs,{project})).state,"current",what);
      assert.equal(fills,had + 1,what + ": the pour filled once");
      const copy = JSON.parse(JSON.stringify(project)), fresh = copy.documents.find(d => d.kind === "pcb");
      WaffleSignals.attach(copy);P.apply(fresh,defs,{project:copy,reuse:false});
      assert.deepEqual(doc.pcbDrawing.pours,fresh.pcbDrawing.pours,what + ": a full repour's copper");
      assert.deepEqual(doc.pcbDrawing.pourSignatures,P.polygonSignatures(doc,defs,{project}),what + ": which the editor signs as the worker did");
    }
    assert.ok(requests > before,"the refill worker filled it");
  } finally {WaffleSchAppearance.singleNegation(single,true);P.live.reset();}
}

async function drcCopperDelta() {
  require(resolve(app,"drc-worker-source.js"));
  require(appFileFrom(app,"drc-pours.js"));
  const p = Waffle.project("Stored copper"), doc = p.documents.find(d => d.kind === "pcb");
  const defs = new Map(p.library.map(d => [d.id,d])), book = doc.rules = WaffleRules.defaults();
  const region = (id,points) => WafflePCBPours.region([points],"Top","GND",{polygon:id});
  const kept = region("right",rect(25,2,30,8)), old = region("left",rect(2,8,15,12));
  doc.outline = rect(0,0,40,20);
  const signal = {...track,points:[[3,5],[16,5]]};
  doc.items = [signal,...[old,kept].map(r => ({...P.make(doc.outline,{net:"GND",layer:"Top"}),id:r.polygon}))];
  doc.pcbDrawing = {pours:[old,kept]};
  U.reset(); U.mark(p);
  const wire = [];
  const worker = new Worker(`
    const {parentPort,workerData} = require("node:worker_threads");
    globalThis.postMessage = msg => parentPort.postMessage(msg);
    new Function("require","module",workerData)();
    parentPort.on("message",data => globalThis.onmessage({data}));
  `, {eval:true,workerData:WaffleDRCWorkerSource});
  const port = {postMessage(data) {wire.push(data);worker.postMessage(data);},terminate:() => worker.terminate()};
  worker.on("message",data => port.onmessage?.({data}));
  worker.on("error",error => port.onerror?.(error));
  const client = WaffleLivePourClient.create(() => port);
  async function check() {
    const version = J.documentVersions(doc,p,true);
    const r = await client.check(doc,defs,p,J,() => true,{operation:"online",version,outer:version.outer,preferences:{},checkPours:true});
    assert.deepEqual(r.pours,WaffleDRCPours.verify(doc,defs,book,{project:p}).violations);
    return r.pours.some(v => v.otherId === signal.id);
  }
  try {
    assert.equal(await check(),false);
    const changed = region("left",rect(2,4,15,6));
    doc.pcbDrawing.pours = [kept,changed]; J.record(p);
    wire.length = 0;
    assert.equal(await check(),true);
    assert.ok(!wire.some(m => m.type === "reset"));
    assert.deepEqual(wire.filter(m => m.type === "copper").flatMap(m => m.rows),[1,changed]);
    doc.pcbDrawing.pours = [old,kept]; J.record(p);
    assert.equal(await check(),false);
  } finally {client.close();}
  // A DRC check that is the first realm to look at copper signed by an earlier build returns what it settled to the page.
  const E = require("../support/earlier-copper.cjs"), root = E.project(), board5 = E.boardOf(root), map5 = E.defsOf(root);
  board5.items.find(row => row.id === "track").points = [[-16, -11], [16, -11]];
  P.apply(board5, map5, {project: root, reuse: false}); E.sign(root);
  const top5 = board5.items.find(row => row.id === "top"), key5 = top5.copperBasis.inputs + "|" + top5.copperBasis.contours;
  U.reset(); U.mark(root);
  const drcWorker = new Worker(`
    const {parentPort,workerData} = require("node:worker_threads");
    globalThis.postMessage = msg => parentPort.postMessage(msg);
    new Function("require","module",workerData)();
    parentPort.on("message",data => globalThis.onmessage({data}));
  `, {eval:true,workerData:WaffleDRCWorkerSource});
  const drcPort = {postMessage(data) {drcWorker.postMessage(data);},terminate:() => drcWorker.terminate()};
  drcWorker.on("message",data => drcPort.onmessage?.({data}));
  drcWorker.on("error",error => drcPort.onerror?.(error));
  const drcClient = WaffleLivePourClient.create(() => drcPort);
  try {
    assert.equal(WaffleLayers.signed.standsFor(key5), undefined, "not yet settled on the page");
    const v5 = J.documentVersions(board5,root,true);
    await drcClient.check(board5,map5,root,J,() => true,{operation:"batch",version:v5,outer:v5.outer,preferences:{},checkPours:true});
    assert.ok(WaffleLayers.signed.standsFor(key5)?.startsWith("6:"), "the DRC worker returned what it settled");
  } finally {drcClient.close();}
}
// Tile sessions over the vertex cap of a followed drag (tests/support/tile-cap.cjs), with the refill in
// the live worker and the tiles in the stand-in for theirs.
async function tileCap() {
  P.live.reset();
  U.reset();
  const cap = require("../support/tile-cap.cjs"), root = Waffle.project("Tile cap");
  const doc = root.documents.find(d => d.kind === "pcb"), map = new Map(root.library.map(d => [d.id, d]));
  cap.board(doc);
  WaffleSignals.attach(root);
  P.apply(doc, map, {project:root,reuse:false});
  const changed = new Set(), before = [], after = [];
  let rev = 0, staged = 0;
  const tell = detail => {rev++;for (const fn of changed) fn(detail);};
  const H = {project:() => root,doc:() => doc,defs:() => map,revision:() => rev,info() {},redraw() {},
    on(name, fn) {if (name === "change") changed.add(fn);},onEdit(fn) {return this.on("change", fn);},
    edit(fn) {U.checkpoint(before,after,U.mark(root));fn();J.record(root);tell({source:"edit"});},
    derive(fn) {fn();J.record(root);tell({source:"pours"});}};
  const F = WaffleFollow;
  G.WaffleFollow = {...F, stage(rank, key, ...rest) {if (key === "live-pour-tiles") staged++;return F.stage(rank, key, ...rest);}};
  try {
    P.tiles.enable(true);P.live.setMode("live");WaffleFollowHost.attach(H); P.live.attach(H);
    U.mark(root);
    await cap.run({host:H,defs:map,options:{project:root},settled:() => !P.live.busy && !P.tiles.busy,tileWorkers:() => tileWorkers,staged:() => staged,
      holdTiles() {heldTiles = [];return () => {const list = heldTiles;heldTiles = null;for (const send of list) send();};}});
    console.log("tile cap: sessions are kept under it, let go when a refill crosses it, built again below it");
  } finally {
    P.live.reset();P.tiles.enable(false);P.tiles.enable(true);P.tiles.setPref("live");
    G.WaffleFollow = F;
    U.reset();
    workers = requests = releases = solversStarted = 0;
  }
}
// An object put back brings back the inputs a pour's copperBasis names. Where the refill makes other copper of them than
// the basis has, it is stored once, with its own basis: the pour read stale behind every refill, without end. how:
//   import  the basis has the source tool's own fill, as an import certifies it
//   saved   the board was poured from a coordinate between two nanometres, which its file rounds
//   page    as import, without a refill worker
async function basisOfOtherCopper(how) {
  P.live.reset();
  U.reset();
  let root = Waffle.project("Put back"), doc = root.documents.find(d => d.kind === "pcb");
  const via = (net, x) => ({id:Waffle.id(),kind:"via",layer:"Multi",net,x,y:10,diameter:.65,drill:.3});
  const map = new Map(root.library.map(d => [d.id, d])), stale = () => P.stale(doc, map, {project:root});
  doc.outline = rect(0,0,40,30);
  doc.items.push(via("SIG", how === "saved" ? (31.845755 + 1) - 1 : 31.845755), via("GND", 5), P.make(rect(1,1,39,29), {net:"GND",layer:"Top"}));
  WaffleSignals.attach(root);
  P.apply(doc, map, {project:root,reuse:false});
  const named = d => d.items.find(i => i.kind === "polygon");
  if (how !== "saved") {
    const {id} = named(doc), drawing = doc.pcbDrawing;
    drawing.pours = [WafflePCBPours.region([rect(1.5,1.5,30,28.5)],"Top","GND",{polygon:id,source:"altium"})];
    named(doc).copperBasis = P.copperBases(doc, drawing.pourSignatures, [id]).get(id);
  }
  root = nativeRoundTrip(root); doc = root.documents.find(d => d.kind === "pcb");
  const pour = named(doc), sig = doc.items.find(i => i.net === "SIG"), first = pour.copperBasis, x = sig.x;
  assert.ok(first && !doc.pcbDrawing.pourSignatures, "the file vouches for its copper with the basis alone");
  WaffleSignals.attach(root);
  assert.deepEqual(stale(), []);
  const changed = new Set(), before = [], after = [];
  let rev = 0, landed = 0;
  const tell = source => {rev++;for (const fn of changed) fn({source});};
  const H = {project:() => root,doc:() => doc,defs:() => map,revision:() => rev,info() {},
    on(name, fn) {if (name === "change") changed.add(fn);},onEdit(fn) {return this.on("change", fn);},
    edit(fn) {U.checkpoint(before,after,U.mark(root));fn();J.record(root);tell("edit");},
    // (recorded by what the landing says it changed, as the editor does)
    derive(fn, {touched}) {fn();J.record(root, touched);landed++;tell("pours");},
    jump(steps) {assert.ok(U.jump(before,after,U.mark(root),steps));tell("undo");}};
  const quiet = async (label, refills) => {
    const from = landed;
    await until(() => !P.live.busy || landed > from + 5, label);
    assert.equal(landed - from, refills, label);
    assert.deepEqual(stale(), [], label);
  };
  U.mark(root);
  P.live.setMode("live");P.live.useWorker(how !== "page");WaffleFollowHost.attach(H); P.live.attach(H);
  try {
    H.edit(() => {sig.x = x + 1;});
    await quiet("moved away", 1);
    assert.equal(pour.copperBasis, first, "a refill for other inputs leaves the basis");
    P.live.setMode("manual");
    H.edit(() => {sig.x = x;});
    // (outputs fill the pour on a copy, which has to settle too)
    assert.equal(P.outputCopper(doc, map, {project:root}).state, "filled");
    assert.equal(pour.copperBasis, first, "outputs leave the board's basis");
    P.live.setMode("live");
    await quiet("put back", 1);
    assert.equal(pour.copperBasis.inputs, first.inputs, "the inputs are the ones the first basis names");
    assert.notEqual(pour.copperBasis.contours, first.contours, "the refill made other copper of them");
    assert.deepEqual(doc.pcbDrawing.pours, P.repourAll(doc, map, {project:root,reuse:false}).regions);
    const healed = pour.copperBasis;
    // (one row to the worker, whose board has to have the new basis too)
    H.edit(() => {doc.items.push({id:Waffle.id(),kind:"track",layer:"Bottom",net:"SIG",width:.2,points:[[3,5],[9,5]]});});
    await quiet("an edit no pour reads", 0);
    H.edit(() => {sig.x = x + 1;}); await quiet("moved away again", 1);
    H.edit(() => {sig.x = x;}); await quiet("put back again", 1);
    assert.equal(pour.copperBasis, healed, "the same copper keeps its basis, as the same object: the row is not written again");
    // Undo and Redo give the basis back with the copper it is of.
    for (let k = 0; k < 5; k++) H.jump(-1);
    await quiet("undone to the first copper", 0);
    assert.deepEqual(named(doc).copperBasis, first);
    H.jump(1); H.jump(1);
    await quiet("redone to the refill's copper", 0);
    assert.deepEqual(named(doc).copperBasis, healed);
    // The basis still guards the copper: other copper behind a signature that holds reads stale.
    const kept = doc.pcbDrawing.pours;
    doc.pcbDrawing.pours = [WafflePCBPours.region([rect(2,2,9,9)],"Top","GND",{polygon:pour.id})];
    rev++;
    assert.deepEqual(stale(), [pour.id], "copper nobody poured is not current");
    doc.pcbDrawing.pours = kept; rev++;
    const saved = nativeRoundTrip(root), copy = saved.documents.find(d => d.kind === "pcb");
    assert.deepEqual(P.stale(copy, map, {project:saved}), [], "a save vouches for the refill's copper");
    console.log("put back ("+how+"): one refill, its copper stored with its own basis");
  } finally {P.live.reset();P.live.useWorker(true);}
}
// Copper an earlier build signed is judged before anything is filled: no refill, and no edit. ("unseen": nothing asks.)
// A mirrored track after that is told, and refilled.
async function earlierCopper(how) {
  P.live.reset();
  U.reset();
  const E = require("../support/earlier-copper.cjs"), root = E.sign(E.project()), doc = E.boardOf(root), map = E.defsOf(root), copper = doc.pcbDrawing.pours;
  const changed = new Set();
  let rev = 0, landed = 0;
  const H = {project:() => root,doc:() => doc,defs:() => map,revision:() => rev,info() {},
    on(name, fn) {if (name === "change") changed.add(fn);},onEdit(fn) {return this.on("change", fn);},
    derive(fn, {touched}) {fn();J.record(root, touched);landed++;rev++;for (const f of changed) f({source:"pours"});}};
  const frames = how !== "unseen" && setInterval(() => P.displayState(doc, map), 1);
  const known = () => doc.items.filter(row => row.copperBasis).every(({copperBasis: b}) => WaffleLayers.signed.standsFor(b.inputs + "|" + b.contours));
  try {
    J.record(root);
    P.live.setMode("live");P.live.useWorker(how === "worker");WaffleFollowHost.attach(H);P.live.attach(H);P.live.schedule();
    await until(() => known() && !P.live.busy, "the copper is judged");
    assert.equal(doc.pcbDrawing.pours, copper, "the copper there is stays");
    assert.deepEqual(E.inputs(doc), ["5:","5:"], "and so do the rows");
    assert.equal(landed, 0, "no edit is told");
    const track = doc.items.find(row => row.id === "track");
    track.points = track.points.map(([x, y]) => [x, -y]);J.record(root, [{doc, items:[track]}]);rev++;for (const f of changed) f({source:"edit"});
    await until(() => landed && !P.live.busy, "the mirrored track is refilled");
    assert.ok(E.covers(doc, "Top", 0, -12) && !E.covers(doc, "Top", 0, 12));
    assert.deepEqual(P.stale(doc, map, {project:root}), []);
    console.log("copper of an earlier build stays until an edit ("+how+")");
  } finally {clearInterval(frames);P.live.reset();P.live.useWorker(true);}
}
// The worker's first job is overtaken before it looks at the board. The page looks, a track is mirrored, and the worker
// goes on from the board it holds: what the page knows of the copper decides, there and here.
// The pour an edit reaches is stored before the ones its copper changes, and pours that change each other's islands without
// end (polygon-boolean-actions.cjs 9j) are given up after that, also when the board goes to the worker whole each time.
async function editFirst(whole) {
  P.live.reset();U.reset();
  const project = Waffle.project("Edit first"), doc = project.documents.find(d => d.kind === "pcb"), told = hearing();
  let defs = new Map(); // (Another map: the client sends the board whole.)
  const via = (id, x, y, net) => ({id, kind:"via", layer:"Multi", net, x, y, diameter:.8, drill:.4}), pour = (id, net, pourIndex, points) => P.make(points, {id, net, layer:"Top", pourIndex});
  doc.outline = rect(-20,-20,60,60);
  doc.items = [via("w",25,27,"W"), via("g",35,5,"G"), pour("held","G",0,rect(10,0,20,10)), pour("v_","V",1,[[13,-8],[17,-8],[17,12],[30,12],[30,16],[13,16]]),
    pour("w_","W",2,rect(24,-5,26,30)), pour("holds","G",3,rect(19.9,0,40,10))];
  P.apply(doc,defs,{project,reuse:false});
  let rev = 0, ended = 0;
  const change = source => {J.record(project);rev++;told.get("change")?.({source});}, fills = [];
  U.mark(project);P.live.setMode("live");
  const H = {project:() => project, doc:() => doc, defs:() => defs, revision:() => rev, on:told.on,
    onEdit(f, o) {return this.on("change",f,o);}, derive(fn) {
      const was = doc.pcbDrawing.pours;
      fn();if (whole) queueMicrotask(() => {defs = new Map();});
      fills.push([...new Set(doc.pcbDrawing.pours.filter(r => !was.includes(r)).map(r => r.polygon))].join());change("pours");
    }};
  WaffleFollowHost.attach(H); P.live.attach(H);
  try {
    doc.items.push(via("v",15,-6,"V"));change();
    await until(() => {ended = fills.length && !P.live.busy ? ended + 1 : 0;return ended > 20;}, "the refill of an edit ends");
    assert.deepEqual(fills,["v_",""],"the pour of the edit, then the failure of all four");
    assert.deepEqual(Object.keys(P.failures(doc)).sort(),["held","holds","v_","w_"]);
    console.log("the pour of an edit comes first, and a chain without end ends");
  } finally {P.live.reset();}
}

async function lateLook() {
  U.reset();
  const E = require("../support/earlier-copper.cjs"), root = E.sign(E.project()), doc = E.boardOf(root), map = E.defsOf(root);
  J.record(root);
  let asked = 0;
  const client = WaffleLivePourClient.create(() => {
    const worker = WaffleWorkerPool.script("packages/pcb-pours/live-pour-worker.js");
    const port = {postMessage(data) {if (data.type !== "refill" || asked++) worker.postMessage(data);}, terminate:() => worker.terminate()};
    // (Its answers are of another board, as those of a job that an edit has overtaken.)
    worker.onmessage = ({data}) => port.onmessage({data:data.signed ? {...data,signed:data.signed.map(([key]) => [key,"6:0"])} : data}); worker.onerror = event => port.onerror(event);
    return port;
  });
  const refill = () => client.refill(doc, map, root, J, ["top","bottom"], {}, () => true), known = () => WaffleLayers.signed.pairs().filter(([key]) => /^5:/.test(key));
  try {
    const first = refill().catch(error => error);
    await until(() => asked === 1, "the first job is sent");
    client.cancel();
    assert.ok((await first).cancelled);
    assert.deepEqual(P.stale(doc, map, {project:root}), []);
    const before = known(), track = doc.items.find(row => row.id === "track");
    track.points = track.points.map(([x, y]) => [x, -y]); J.record(root, [{doc, items:[track]}]);
    const result = await refill();
    assert.equal(result.transport.mode, "journal", "the worker goes on from the board it held");
    assert.deepEqual(result.ids, ["top"], "the pour round the mirrored track is filled again");
    assert.deepEqual(known(), before, "what the page knows stays");
    console.log("a worker that looks late goes by what the page found");
  } finally {client.close();}
}
// A speculative refill over a drag position never settles a pair: moving back to the right place stays current.
async function speculatePassing() {
  U.reset();
  const E = require("../support/earlier-copper.cjs"), root = E.project(), doc = E.boardOf(root), map = E.defsOf(root);
  const track = doc.items.find(row => row.id === "track");
  track.points = [[-16, -10], [16, -10]];
  P.apply(doc, map, {project: root, reuse: false}); E.sign(root);
  const right = track.points;
  doc.items.find(row => row.id === "top").locked = true;
  track.points = right.map(([x, y]) => [x, y + 3]); J.record(root);
  const client = WaffleLivePourClient.create(() => WaffleWorkerPool.script("packages/pcb-pours/live-pour-worker.js"));
  try {
    await client.refill(doc, map, root, J, ["top","bottom"], {}, () => true);
    const over = {...track, points:right.map(([x, y]) => [x, -y])};
    await client.speculate(doc, {overlay:[{id:track.id, item:over}], removed:[], defs:map, project:root, journal:J, known:["top","bottom"], failed:{}}, () => true);
    track.points = right; J.record(root, [{doc, items:[track]}]);
    await client.refill(doc, map, root, J, ["top","bottom"], {}, () => true);
    assert.deepEqual(P.stale(doc, map, {project:root}), [], "the drop at the right place is current");
    console.log("a speculative refill over a drag settles no pair");
  } finally {client.close();}
}
// A refill worker that loses the same board twice is given up (service-failed).
// 1) Try Again (WaffleFaults.retry -> polygon-pour.js retryRefill) refills the stale board without another edit.
// 2) Full Repour All (repourPooled finally -> live.client.again()) also clears the failure so later edits refill in the worker.
async function failedRefillRecovery() {
  P.live.reset(); U.reset();
  const project = Waffle.project("Failed refill"), doc = project.documents.find(d => d.kind === "pcb");
  const defs = new Map(project.library.map(d => [d.id, d])), told = hearing();
  const via = {id:"v1", kind:"via", layer:"Multi", net:"SIG", x:10, y:10, diameter:.8, drill:.4};
  const anchor = {id:"v0", kind:"via", layer:"Multi", net:"GND", x:30, y:20, diameter:.8, drill:.4};
  const pour = P.make(rect(1,1,39,29), {id:"p1", net:"GND", layer:"Top", clearance:.3});
  doc.outline = rect(0,0,40,30);
  doc.items = [anchor, via, pour];
  WaffleSignals.attach(project); P.apply(doc, defs, {project, reuse:false});
  let rev = 0;
  const change = source => { J.record(project); rev++; told.get("change")?.({source}); };
  const H = {
    project: () => project, doc: () => doc, defs: () => defs, revision: () => rev, drag: () => null,
    info() {}, on: told.on,
    onEdit(f, o) { return this.on("change", f, o); },
    derive(fn) { fn(); change("pours"); }
  };
  const savedLazy = G.WaffleLazy;
  G.WaffleLazy = {...savedLazy, need: async name => { if (name === "WaffleFaultNotice") return {show() {}}; return savedLazy?.need?.(name); }};
  U.mark(project); P.live.setMode("live"); WaffleFollowHost.attach(H); P.live.attach(H); P.live.useWorker(true);
  try {
    // 1. Two crashes on the same edit -> service-failed; Try Again refills without another edit.
    crashCount = 2;
    via.x = 12; change();
    await until(() => WaffleFaults.failed().some(f => f.id.startsWith("refill:")) && !P.live.busy, "two losses fail the board's refill");
    assert.deepEqual(P.stale(doc, defs, {project}), ["p1"], "the board stays stale while refill is failed");
    const [failed] = WaffleFaults.failed().filter(f => f.id.startsWith("refill:"));
    WaffleFaults.retry(failed.key);
    await until(() => !P.live.busy && !P.stale(doc, defs, {project}).length, "Try Again (retryRefill) refills without another edit");
    assert.deepEqual(WaffleFaults.failed().filter(f => f.id.startsWith("refill:")), []);
    assert.deepEqual(doc.pcbDrawing.pours, P.repourAll(doc, defs, {project, reuse:false}).regions);

    // 2. Fail again; partial repour (options.only) keeps it failed, while full Repour All calls live.client.again().
    crashCount = 2;
    via.x = 14; change();
    await until(() => WaffleFaults.failed().some(f => f.id.startsWith("refill:")) && !P.live.busy, "second failure");
    await P.repour(doc, defs, {project, only:["p1"]}, fn => { fn(); change(); }, () => {});
    assert.equal(WaffleFaults.failed().filter(f => f.id.startsWith("refill:")).length, 1, "options.only does not reset the failed refill service");
    via.x = 16; change();
    await until(() => !P.live.busy, "edit while still failed settles quickly");
    assert.deepEqual(P.stale(doc, defs, {project}), ["p1"], "still refused until reset");
    await P.repour(doc, defs, {project}, fn => { fn(); change(); }, () => {});
    assert.deepEqual(WaffleFaults.failed().filter(f => f.id.startsWith("refill:")), [], "Repour All calls live.client.again()");
    assert.deepEqual(P.stale(doc, defs, {project}), [], "Repour All filled the board");
    const before = requests;
    via.x = 18; change();
    await until(() => !P.live.busy && !P.stale(doc, defs, {project}).length, "a later edit refills in the worker again");
    assert.ok(requests > before, "the refill worker answered after Repour All reset it");
    assert.deepEqual(doc.pcbDrawing.pours, P.repourAll(doc, defs, {project, reuse:false}).regions);
    console.log("failed refill recovery: Try Again (retryRefill) and Repour All (again) OK");
  } finally {
    crashCount = 0;
    P.live.reset();
    if (savedLazy === undefined) delete G.WaffleLazy; else G.WaffleLazy = savedLazy;
  }
}
async function outerKeysAndMeanderMirror() {
  U.reset();
  const p = Waffle.project("OuterMirror"), doc = p.documents.find(d => d.kind === "pcb");
  const defs = new Map(p.library.map(d => [d.id, d]));
  doc.name = "M";
  doc.outline = rect(0, 0, 50, 30);
  const t1 = {id: "t1", kind: "track", layer: "Top", net: "A", width: .2, points: [[5, 5], [15, 5]]};
  const t2 = {id: "t2", kind: "track", layer: "Top", net: "B", width: .2, points: [[5, 6], [15, 6]]};
  doc.items = [t1, t2];
  const R = WaffleRules, book = R.migrate(R.stored(doc, p) || R.defaults());
  R.placeRule(book.list, R.make("boardOutlineClearance", "Edge", {id: "edge", gap: .5}), 1);
  R.store(doc, p, book);
  U.mark(p);

  const wire = [];
  const worker = new Worker(`
    const {parentPort, workerData} = require("node:worker_threads");
    globalThis.postMessage = msg => parentPort.postMessage(msg);
    new Function("require", "module", workerData)();
    parentPort.on("message", data => globalThis.onmessage({data}));
  `, {eval: true, workerData: WaffleDRCWorkerSource});
  const port = {postMessage(data) { wire.push(data); worker.postMessage(data); }, terminate: () => worker.terminate()};
  worker.on("message", data => port.onmessage?.({data}));
  worker.on("error", error => port.onerror?.(error));
  const client = WaffleLivePourClient.create(() => port);
  const ask = () => {
    J.record(p);
    const v = J.documentVersions(doc, p, true);
    const outer = [v.floor, J.outerOf(v), v.project, v.parameters, v.library, v.others].join("/");
    return client.check(doc, defs, p, J, () => true, {operation: "online", version: v, outer, preferences: {}, checkPours: true});
  };
  try {
    const r0 = await ask();
    assert.equal(r0.mode, "full");
    const v0 = client.versionsFor(p, J);

    // Meander edit: sameVersions stays true (no refill snapshot) and DRC mirror skips fields/drawing re-send.
    t1.points = [[5, 5], [15.5, 5]];
    doc.lengthTuning = {version: 1, groups: [], targets: {}, meanders: [{id: "m1", source: {trackId: "t1"}}]};
    J.record(p);
    const v1 = client.versionsFor(p, J);
    assert.equal(client.sameVersions(v0, v1, doc), true, "meander edit keeps live-pour sameVersions true");
    wire.length = 0;
    const rMeander = await ask();
    assert.equal(rMeander.mode, "incremental", "meander edit stays incremental in DRC worker");
    assert.ok(!wire.some(m => m.type === "fields" || m.type === "drawing" || m.type === "reset"),
      "meander edit sends no fields/drawing/reset to DRC worker: " + wire.map(m => m.type).join(","));

    // Board rename, tuning targets, and waivers pass keyVersions to the worker and skip whole-board rebuild.
    for (const [label, edit] of [
      ["board rename", () => { doc.name = "Renamed"; }],
      ["tuning targets", () => { doc.lengthTuning.targets = {"net:A": 12}; }],
      ["drcWaivers", () => { doc.drcWaivers = [{id: "w1", type: "clearance"}]; }]
    ]) {
      edit();
      const r = await ask();
      assert.notEqual(r.mode, "full", label + " skips whole-board rebuild in worker (got " + r.mode + ": " + r.why + ")");
    }

    // Outline change still triggers a full rebuild in the worker and matches fresh DRC.
    doc.outline = rect(0, 0, 14, 30);
    const rOutline = await ask();
    assert.equal(rOutline.mode, "full", "outline edit triggers full rebuild in worker");
    assert.ok(rOutline.violations.some(v => v.type === "boardOutlineClearance"), "outline violation detected");
    console.log("outer keys and meander mirror: live-pour-client + DRC worker OK");
  } finally {
    client.close();
    U.reset();
  }
}
const cases = [
  [tileCap], [main], [dormantScope],
  ...["import","saved","page"].map(how => [basisOfOtherCopper, how]),
  ...["timeout","manual","occluded"].map(mode => [interruptedRefill, mode]),
  ...["worker","page","unseen"].map(how => [earlierCopper, how]),
  [lateLook], [speculatePassing], [rejectedResult], [copperText], [editFirst], [editFirst, "whole"], [drcCopperDelta], [failedRefillRecovery],
  [outerKeysAndMeanderMirror]
];
require("../support/async-suite.cjs")(() => (async () => {
  for (const [check, fixture] of cases) await check(fixture);
  if (withSolvers) {
    assert.ok(solversStarted >= 2, "the refill worker started its solve workers: " + solversStarted);
    console.log("solve workers: " + solversStarted + " started");
  }
})().finally(() => P.live.reset()));
