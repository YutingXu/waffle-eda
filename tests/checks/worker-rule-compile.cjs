"use strict";
// Rule mirrors in live-pour-worker.js and drc-worker.js keep compiled rules and their derived indexes
// (compiled, signalEnv, component-classes map, design-query indexes) across item deltas under scoped
// rules without busting WeakMap caches.
// Run: node tests/checks/worker-rule-compile.cjs
if (!globalThis.process?.versions?.node) return; // Worker threads are unavailable in the JSC test shim.

const assert = require("node:assert/strict");
require("../support/follow.cjs").page({runs: true});
const {Worker} = require("node:worker_threads");
const {readFileSync} = require("node:fs");
const {resolve} = require("node:path");
const {appFileFrom} = require("../support/app-source-paths.cjs");
const {thread} = require("../support/packed-mirror.cjs");

const root = process.argv[2] ? resolve(process.argv[2]) : resolve(__dirname, "../..");
const app = resolve(root, "app");
new Function(readFileSync(resolve(app, "translator-worker-modules.js"), "utf8"))();
for (const file of [
  ...WaffleTranslatorWorkerModules["polygon-pour"],
  "parts.js", "viastack.js", "rooms.js", "undo-store.js", "finding-table.js", "live-pour-client.js", "drc-pours.js"
]) require(appFileFrom(app, file));
require(resolve(app, "drc-worker-source.js"));

const G = globalThis;
const A = Waffle, P = WafflePolygonPour, R = WaffleRules, PR = WaffleProjectRules, Q = WaffleDesignQueryRecord, U = WaffleUndoStore, J = WaffleJournal;
G.document = {baseURI: "https://waffle.test/app/index.html"};
G.Worker = Worker;

const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const wait = (ms = 2) => new Promise(ok => setTimeout(ok, ms));
async function until(pred, label) {
  for (let i = 0; i < 4000 && !pred(); i++) await wait();
  assert.ok(pred(), label);
}

// Worker instrumentation shared by both live-pour-worker and drc-worker Node threads.
// Wraps the dynamic entry points of compile(), signalEnv, component-classes map, and compiled(),
// and serves "__statsReset", "__stats", and "__inspect" (oracle digest vs an isolated cold compile).
const WORKER_HOOKS = `
(() => {
  "use strict";
  let installed = false;
  let paused = false;
  let stats = {contextCalls: 0, newCompiled: 0, signalEnvRebuilds: 0, ccMapRebuilds: 0};
  let capturedDefs = null;
  const seenCompiled = new WeakSet(), seenEnvs = new WeakSet(), seenCC = new WeakSet();
  const sortStr = xs => [...xs].sort();
  function subjectList(doc, defs) {
    const out = [];
    for (const item of doc.items || []) {
      for (const s of globalThis.WaffleRules.kit.ruleSubjects(item, defs, doc)) {
        const at = item.kind === "part" ? [item.x, item.y] : item.points ? item.points[0] : [item.x, item.y];
        if (!s.box && at && Number.isFinite(at[0]) && Number.isFinite(at[1])) s.box = [at[0], at[1], at[0], at[1]];
        out.push(s);
      }
    }
    for (const net of ["GND", "VCC", "SIG", "DATA_P", "DP_P", "DP_N", "NET_X", "UNUSED"]) out.push({kind: "net", name: net, net});
    return out;
  }
  function digest(doc, defs, compiled) {
    const subs = subjectList(doc, defs);
    const match = {};
    for (const type of ["clearance", "polygonConnect", "width", "routingLayers", "length", "solderMask"]) {
      match[type] = (compiled.byType[type] || []).map(row => [
        row.id, row.priority, row.gap ?? row.min ?? row.style ?? null,
        subs.map(s => (row.m1(s) ? "1" : "0") + (row.m2 ? (row.m2(s) ? "1" : "0") : "")).join("")
      ]);
    }
    const resolve = globalThis.WaffleRules.resolver(doc, {compiled});
    const copper = subs.filter(s => s.net !== undefined);
    const clearance = [];
    for (let i = 0; i < copper.length; i++) {
      for (let j = i; j < copper.length; j++) {
        clearance.push(resolve.clearanceBetween(copper[i], copper[j]));
      }
    }
    const routing = [];
    for (const layer of ["Top", "Bottom"]) {
      for (const a of ["GND", "VCC", "SIG", "DATA_P"]) {
        for (const b of ["GND", "VCC", "SIG", "DATA_P"]) routing.push(resolve.routingClearance(a, b, layer));
      }
    }
    const polygonConnect = copper.filter(s => s.kind === "pad" || s.kind === "via").map(s => resolve("polygonConnect", s));
    const width = copper.filter(s => s.kind === "track").map(s => resolve("width", s));
    const M = compiled.members(["clearance", "polygonConnect", "width"]);
    const netNames = M.netNames || ["GND", "VCC", "SIG", "DATA_P", "DP_P", "DP_N", "NET_X", "UNUSED"];
    const membership = {
      forced: sortStr(M.forced || []),
      nets: M.nets ? netNames.map(n => [n, M.net(n)]) : null,
      components: M.components ? ["R1", "R2", "R99", "C1"].map(c => [c, M.component(c)]) : null,
      distances: M.distances,
      roomNames: M.roomNames
    };
    return JSON.stringify({match, clearance, routing, polygonConnect, width, membership});
  }
  globalThis.__testInstallHooks = () => {
    if (installed) return;
    if (!globalThis.WaffleRules || !globalThis.WaffleDesignQuery || !globalThis.WaffleSignals || !globalThis.WaffleComponentClasses) return;
    installed = true;
    const Q = globalThis.WaffleDesignQuery, R = globalThis.WaffleRules, S = globalThis.WaffleSignals, CC = globalThis.WaffleComponentClasses;
    const origContext = Q.context, origCompiled = R.compiled, origScopeEnv = S.scopeEnv, origCCMap = CC.map;
    globalThis.WaffleDesignQuery = Object.freeze({
      ...Q,
      context(...args) {
        if (!paused) stats.contextCalls++;
        return origContext.apply(this, args);
      }
    });
    R.compiled = function(...args) {
      if (!paused && args[1]?.defs) capturedDefs = args[1].defs;
      const res = origCompiled.apply(this, args);
      if (!paused && res && !seenCompiled.has(res)) { seenCompiled.add(res); stats.newCompiled++; }
      return res;
    };
    globalThis.WaffleSignals = Object.freeze({
      ...S,
      scopeEnv(...args) {
        const res = origScopeEnv.apply(this, args);
        if (!paused && res && !seenEnvs.has(res)) { seenEnvs.add(res); stats.signalEnvRebuilds++; }
        return res;
      }
    });
    globalThis.WaffleComponentClasses = Object.freeze({
      ...CC,
      map(...args) {
        const res = origCCMap.apply(this, args);
        if (!paused && res && !seenCC.has(res)) { seenCC.add(res); stats.ccMapRebuilds++; }
        return res;
      }
    });
  };
  globalThis.__testHandleRpc = data => {
    globalThis.__testInstallHooks();
    if (data.type === "__statsReset") {
      stats = {contextCalls: 0, newCompiled: 0, signalEnvRebuilds: 0, ccMapRebuilds: 0};
      parentPort.postMessage({id: data.id, type: "__rpc", result: true});
      return true;
    }
    if (data.type === "__stats") {
      parentPort.postMessage({id: data.id, type: "__rpc", result: {...stats}});
      return true;
    }
    if (data.type === "__inspect") {
      const project = globalThis.WaffleJournal?.root?.();
      const doc = project?.documents?.find(d => d.kind === "pcb");
      const defs = capturedDefs || new Map((project?.library || []).map(d => [d.id, d]));
      const before = {...stats};
      const kept = globalThis.WaffleRules.compiled(doc, {defs, project});
      const after = {...stats};
      const inspectCreatedNewCompile = after.contextCalls > before.contextCalls || after.newCompiled > before.newCompiled;
      const keptDigest = digest(doc, defs, kept);
      let coldDigest;
      paused = true;
      const savedStore = globalThis.WaffleJournal, savedSummary = globalThis.WaffleEditSummary;
      try {
        const coldProject = structuredClone({...project, documents: project.documents.map(d => ({...d, items: d.items.map(i => globalThis.WafflePackedBoard?.plain(i) ?? i)}))});
        const coldDoc = coldProject.documents.find(d => d.kind === "pcb");
        const coldDefs = new Map((coldProject.library || []).map(d => [d.id, d]));
        globalThis.WaffleJournal = undefined;
        if (savedSummary) globalThis.WaffleEditSummary = {...savedSummary, cursor: () => null};
        globalThis.WaffleSignals.attach(coldProject);
        const cold = globalThis.WaffleRules.compiled(coldDoc, {defs: coldDefs, project: coldProject});
        coldDigest = digest(coldDoc, coldDefs, cold);
      } finally {
        globalThis.WaffleJournal = savedStore;
        globalThis.WaffleEditSummary = savedSummary;
        paused = false;
      }
      parentPort.postMessage({id: data.id, type: "__rpc", result: {inspectCreatedNewCompile, keptDigest, coldDigest}});
      return true;
    }
    return false;
  };
})();
`;

function rpcHelper(worker) {
  let nextRpcId = 1;
  const pending = new Map();
  const failAll = err => {
    for (const [, {no}] of pending) no(err);
    pending.clear();
  };
  worker.on("message", data => {
    if (data?.type === "__rpc") {
      const entry = pending.get(data.id);
      if (entry) { pending.delete(data.id); entry.ok(data.result); }
    }
  });
  worker.on("error", failAll);
  worker.on("exit", code => { if (code !== 0) failAll(Error("worker exited with code " + code)); });
  return (type, extra = {}) => new Promise((ok, no) => {
    const id = nextRpcId++;
    pending.set(id, {ok, no});
    try { worker.postMessage({type, id, ...extra}); } catch (e) { pending.delete(id); no(e); }
  });
}

// Build a board with a companion schematic sheet, rooms, component classes, signal directives,
// net classes, differential pair, parts, tracks, vias, and scoped pours.
function buildProject() {
  const project = A.project("WorkerRuleCompile");
  const defs = new Map(project.library.map(d => [d.id, d]));
  const resDef = WaffleParts.catalogue.find(d => d.id === "std-r");
  const capDef = WaffleParts.catalogue.find(d => d.id === "std-c");
  for (const d of [resDef, capDef]) if (d && !defs.has(d.id)) { defs.set(d.id, structuredClone(d)); project.library.push(defs.get(d.id)); }

  const sch = project.documents.find(d => d.kind === "schematic");
  sch.items.push(
    {id: "sch-r1", kind: "part", def: "std-r", ref: "R1", link: "link-r1", x: 0, y: 0, angle: 0},
    {id: "sch-r2", kind: "part", def: "std-r", ref: "R2", link: "link-r2", x: 10, y: 0, angle: 0},
    {id: "sch-dir", kind: "directive", net: "DATA_P", x: 5, y: 5, signal: "BUS_DATA", polarity: 1, tags: ["HighSpeed"], netClass: "Power"},
    {id: "sch-dir-unplaced", kind: "directive", placed: false, net: "DATA_P", signal: "BUS_DATA", polarity: 1, tags: ["HighSpeed"], netClass: "Power"},
    {id: "sch-wire", kind: "wire", net: "SIG", points: [[0, 0], [10, 0]]}
  );

  const board = project.documents.find(d => d.kind === "pcb");
  board.outline = rect(0, 0, 50, 40);
  board.rooms = [{id: "room-east", name: "East", points: rect(24, 0, 50, 40)}];
  board.componentClasses = {Bypass: ["C1"], Critical: ["R1"]};
  board.items.push(
    {id: "p-r1", kind: "part", def: "std-r", ref: "R1", link: "link-r1", x: 8, y: 12, angle: 0, layer: "Top", pinNets: {"1": "GND", "2": "SIG"}, parameters: {"Component Class": "LoadParts", Value: "10k"}},
    {id: "p-r2", kind: "part", def: "std-r", ref: "R2", link: "link-r2", x: 30, y: 12, angle: 0, layer: "Top", pinNets: {"1": "DATA_P", "2": "VCC"}, parameters: {"Component Class": "LoadParts", Value: "10k"}},
    {id: "p-c1", kind: "part", def: "std-c", ref: "C1", x: 14, y: 20, angle: 0, layer: "Top", pinNets: {"1": "VCC", "2": "GND"}, parameters: {Value: "100n"}},
    {id: "trk-sig", kind: "track", layer: "Top", net: "SIG", width: 0.18, points: [[5, 6], [20, 6]]},
    {id: "trk-dp", kind: "track", layer: "Top", net: "DATA_P", width: 0.19, points: [[6, 16], [22, 16]]},
    {id: "trk-pwr", kind: "track", layer: "Bottom", net: "VCC", width: 0.25, points: [[28, 22], [42, 22]]},
    {id: "trk-dp-p", kind: "track", layer: "Top", net: "DP_P", width: 0.20, points: [[6, 28], [26, 28]]},
    {id: "trk-dp-n", kind: "track", layer: "Top", net: "DP_N", width: 0.20, points: [[6, 31], [26, 31]]},
    {id: "via-1", kind: "via", layer: "Multi", net: "SIG", x: 18, y: 18, diameter: 0.65, drill: 0.3},
    P.make(rect(1, 1, 49, 39), {id: "poly-gnd", net: "GND", layer: "Top", pourIndex: 1}),
    P.make(rect(3, 3, 25, 22), {id: "poly-data", net: "DATA_P", layer: "Top", pourIndex: 2}),
    P.make(rect(1, 1, 49, 39), {id: "poly-bot", net: "GND", layer: "Bottom", pourIndex: 3})
  );

  WaffleSignals.attach(project);
  PR.edit(project, b => {
    const rec = src => ({languageVersion: 1, source: src});
    const baseCl = b.list.find(r => r.type === "clearance");
    const basePc = b.list.find(r => r.type === "polygonConnect");
    const baseW = b.list.find(r => r.type === "width");
    const sc = (tpl, id, src, extra) => ({...structuredClone(tpl), id, name: id, priority: 1, enabled: true, scope: rec(src), ...extra});
    b.list.push(
      sc(baseCl, "cl-power", 'object in class "Power"', {scope2: rec("object"), gap: 0.35}),
      sc(baseCl, "cl-cc", 'object in component class "Bypass" and on layer "Top"', {scope2: rec("object"), gap: 0.42}),
      sc(baseCl, "cl-room", 'object in room "East"', {scope2: rec("object"), gap: 0.31}),
      sc(baseCl, "cl-comp", 'object where component.designator = "R1" or net.name = "DATA_P"', {scope2: rec("object"), gap: 0.46}),
      sc(baseCl, "cl-signal", 'object in signal "BUS_DATA"', {scope2: rec("object"), gap: 0.39}),
      sc(basePc, "pc-loads", 'object where (in component class "Critical" or component.designator = "R2")', {style: "direct"}),
      sc(baseW, "w-hs", 'track in class "HighSpeed" and on layer "Top"', {min: 0.22, preferred: 0.25, max: 1.0})
    );
    let pri = 1;
    for (const r of b.list) if (r !== baseCl && r !== basePc && r !== baseW) r.priority = pri++;
    baseCl.priority = pri++; baseCl.gap = 0.20;
    basePc.priority = pri++;
    baseW.priority = pri++;
  });
  R.store(board, project, {
    ...PR.forBoard(project, board),
    netClasses: {Power: ["GND", "VCC"], HighSpeed: ["SIG", "DATA_P"]},
    diffPairs: [{name: "DP", positive: "DP_P", negative: "DP_N"}],
    diffPairClasses: {DiffBus: ["DP"]}
  });
  assert.ok(P._internal.scopedWorkerSnapshot(board, project), "test board must activate live-pour-worker rescope path");
  return {project, board, sch, defs: new Map(project.library.map(d => [d.id, d]))};
}

function compareOracle(label, res) {
  assert.equal(res.keptDigest, res.coldDigest, label + ": kept worker compile oracle differs from fresh cold compile");
}

function assertZeroRecompiles(label, stats) {
  assert.equal(stats.contextCalls, 0, label + ": expected 0 compile() calls, got " + JSON.stringify(stats));
  assert.equal(stats.newCompiled, 0, label + ": expected 0 new compiled objects, got " + JSON.stringify(stats));
  assert.equal(stats.signalEnvRebuilds, 0, label + ": expected 0 signalEnv rebuilds, got " + JSON.stringify(stats));
  assert.equal(stats.ccMapRebuilds, 0, label + ": expected 0 component-class map rebuilds, got " + JSON.stringify(stats));
}

function canonicalPours(board) {
  return JSON.stringify((board.pcbDrawing?.pours || []).map(r => ({
    polygon: r.polygon, net: r.net, layer: r.layer, bounds: r.bounds, rings: P.rings(r)
  })));
}

function checkColdCopper(label, project, board, defs) {
  const coldProject = JSON.parse(JSON.stringify(project));
  const coldBoard = coldProject.documents.find(d => d.kind === "pcb");
  WaffleSignals.attach(coldProject);
  P.apply(coldBoard, defs, {project: coldProject, reuse: false});
  assert.equal(canonicalPours(board), canonicalPours(coldBoard), label + ": poured copper differs from fresh cold solve");
}

// Mutation sequence shared across both live-pour-worker and drc-worker differential suites.
function mutationSteps(S, applyEdit) {
  const {project, board, sch, defs} = S;
  const item = id => board.items.find(i => i.id === id);
  const resDef = defs.get("std-r"), capDef = defs.get("std-c");
  let uid = 1;
  return [
    // Initial 10 pure geometry moves (tracks, vias, parts, including across room/pour boundaries).
    ...Array.from({length: 10}, (_, k) => ({
      name: "pure move #" + (k + 1),
      pureMove: true,
      run: () => applyEdit(() => {
        if (k % 3 === 0) { const t = item("trk-sig"); t.points = [[5, 6 + (k + 1) * 0.6], [20 + (k % 2 ? 7 : 0), 6 + (k + 1) * 0.6]]; }
        else if (k % 3 === 1) { const v = item("via-1"); v.x = 18 + (k % 4) * 2.5; v.y = 18 - (k % 3) * 1.2; }
        else { const p = item("p-r1"); p.x = 8 + (k % 3); p.y = 12 + (k % 2); p.angle = (p.angle + 90) % 360; }
      })
    })),
    // Scope-affecting mutations.
    {
      name: "track net rename",
      run: () => applyEdit(() => { item("trk-sig").net = "DATA_P"; })
    },
    {
      name: "via net rename",
      run: () => applyEdit(() => { item("via-1").net = "GND"; })
    },
    {
      name: "track layer change",
      run: () => applyEdit(() => { item("trk-dp").layer = "Bottom"; })
    },
    {
      name: "part ref rename",
      run: () => applyEdit(() => { item("p-r1").ref = "R99"; item("p-r2").ref = "R1"; })
    },
    {
      name: "part pinNets edit",
      run: () => applyEdit(() => { item("p-r2").pinNets = {"1": "GND", "2": "SIG"}; })
    },
    {
      name: "part def footprint swap",
      run: () => applyEdit(() => { item("p-r1").def = capDef.id; })
    },
    {
      name: "part parameters component class edit",
      run: () => applyEdit(() => { item("p-r2").parameters = {...item("p-r2").parameters, "Component Class": "Critical"}; })
    },
    {
      name: "add part in Bypass & R1",
      run: () => applyEdit(() => {
        board.items.push({id: "p-added-" + (++uid), kind: "part", def: resDef.id, ref: "R2", x: 35, y: 20, angle: 0, layer: "Top", pinNets: {"1": "DATA_P", "2": "GND"}, parameters: {"Component Class": "Bypass"}});
      })
    },
    {
      name: "delete added part",
      run: () => applyEdit(() => {
        const idx = board.items.findIndex(i => i.id.startsWith("p-added-"));
        if (idx >= 0) board.items.splice(idx, 1);
      })
    },
    {
      name: "add polygon",
      run: () => applyEdit(() => {
        board.items.push(P.make(rect(28, 6, 44, 24), {id: "poly-added", net: "VCC", layer: "Top", pourIndex: 0}));
      })
    },
    {
      name: "edit polygon net and bounds",
      run: () => applyEdit(() => {
        const poly = item("poly-added");
        poly.net = "DATA_P"; poly.points = rect(26, 6, 44, 24);
      })
    },
    {
      name: "delete added polygon",
      run: () => applyEdit(() => {
        const idx = board.items.findIndex(i => i.id === "poly-added");
        if (idx >= 0) { board.items.splice(idx, 1); WaffleCopper.drop(board, ["poly-added"]); }
      })
    },
    {
      name: "doc.componentClasses edit",
      run: () => applyEdit(() => {
        board.componentClasses = {Bypass: ["R99", "C1"], Critical: ["R1", "R2"]};
      })
    },
    {
      name: "netClasses & diffPairs edit",
      run: () => applyEdit(() => {
        R.store(board, project, {
          ...PR.forBoard(project, board),
          netClasses: {Power: ["GND", "VCC", "DATA_P"], HighSpeed: ["SIG"]},
          diffPairs: [{name: "DP", positive: "DP_P", negative: "DP_N"}],
          diffPairClasses: {DiffBus: ["DP"]}
        });
      })
    },
    {
      name: "doc.rooms reshape/move",
      run: () => applyEdit(() => {
        board.rooms = [{id: "room-east", name: "East", points: rect(12, 0, 50, 40)}];
      })
    },
    {
      name: "schematic part Component Class edit",
      run: () => applyEdit(() => {
        const sp = sch.items.find(i => i.id === "sch-r2");
        sp.parameters = {...sp.parameters, "Component Class": "Bypass"};
      })
    },
    {
      name: "schematic directive & wire edit",
      run: () => applyEdit(() => {
        const dir = sch.items.find(i => i.id === "sch-dir");
        dir.signal = "BUS_ALT"; dir.net = "SIG";
        const unplaced = sch.items.find(i => i.id === "sch-dir-unplaced");
        unplaced.signal = "BUS_ALT"; unplaced.net = "SIG";
        sch.items.find(i => i.id === "sch-wire").net = "DATA_P";
      })
    },
    {
      name: "project.rules scoped rule edit",
      run: () => applyEdit(() => {
        PR.edit(project, b => {
          const cl = b.list.find(r => r.id === "cl-room");
          if (cl) cl.gap = 0.52;
          const sigRule = b.list.find(r => r.id === "cl-signal");
          if (sigRule) sigRule.scope = Q.selector("signal", "BUS_ALT");
        });
      })
    },
    // Repeated pure geometry moves AFTER scope mutations verify cache stays warm again.
    ...Array.from({length: 5}, (_, k) => ({
      name: "post-mutation pure move #" + (k + 1),
      pureMove: true,
      run: () => applyEdit(() => {
        if (k % 2 === 0) { const t = item("trk-pwr"); t.points = [[28, 22 - k * 0.5], [42, 22 - k * 0.5]]; }
        else { const p = item("p-c1"); p.x = 14 + k; p.y = 20 + k * 0.5; }
      })
    }))
  ];
}

function spawnWorker(bootstrap, workerData, onOut) {
  const worker = thread(bootstrap, {workerData});
  const rpc = rpcHelper(worker);
  const port = {
    postMessage(data) { onOut?.(data); worker.postMessage(data); },
    terminate() { return worker.terminate(); }
  };
  worker.on("message", data => { if (data?.type !== "__rpc") port.onmessage?.({data}); });
  worker.on("error", e => port.onerror?.(e));
  return {worker, rpc, port};
}

// ------------------------------------------------------------------ Suite 1: live-pour-worker rescope/refill delta path
async function testPourWorkerRescope() {
  const S = buildProject();
  const {project, board, defs} = S;
  const savedPool = G.WaffleWorkerPool;
  let workerInstance = null, rpc = null;
  const outgoingRefills = [];

  const bootstrap = `
    const {parentPort, workerData:{app}} = require("node:worker_threads");
    const {readFileSync} = require("node:fs");
    const {resolve} = require("node:path");
    ${WORKER_HOOKS}
    globalThis.importScripts = (...files) => {
      for (const file of files) new Function("require", "module", readFileSync(resolve(app, "packages", "pcb-pours", file), "utf8"))();
      globalThis.__testInstallHooks();
    };
    globalThis.postMessage = data => parentPort.postMessage(data);
    new Function("require", "module", readFileSync(resolve(app, "packages", "pcb-pours", "live-pour-worker.js"), "utf8"))();
    parentPort.on("message", data => {
      if (globalThis.__testHandleRpc(data)) return;
      globalThis.onmessage({data});
    });
  `;

  G.WaffleWorkerPool = {
    start: file => WaffleWorkerPool.script(file),
    script(name) {
      assert.equal(name, "packages/pcb-pours/live-pour-worker.js");
      const spawned = spawnWorker(bootstrap, {app}, data => {
        if (data.type === "refill") outgoingRefills.push({incremental: !!data.incremental, rescope: !!data.rescope, sameBoard: !!data.sameBoard});
      });
      workerInstance = spawned.worker; rpc = spawned.rpc;
      return spawned.port;
    }
  };

  P.apply(board, defs, {project, reuse: false});
  U.reset(); U.mark(project);
  let revision = 0;
  const listeners = new Set(), previous = [], future = [];
  const emit = source => { revision++; for (const fn of listeners) fn({source}); };
  const host = {
    project: () => project, doc: () => board, defs: () => defs, revision: () => revision,
    on(name, fn) { if (name === "change") listeners.add(fn); }, onEdit(f, o) { return this.on("change", f, o); },
    info() {},
    edit(fn) { U.checkpoint(previous, future, U.mark(project)); fn(); J.record(project); emit(); },
    derive(fn) { fn(); J.record(project); emit("pours"); }
  };

  try {
    P.live.setMode("live");
    WaffleFollowHost.attach(host); P.live.attach(host);

    // Warm-up move triggers first snapshot + refill (rescope path on pure move once warmed).
    const trk = board.items.find(i => i.id === "trk-sig");
    host.edit(() => { trk.points = [[5, 6.2], [20, 6.2]]; });
    await until(() => workerInstance && rpc, "pour worker started on first stale edit");
    let settleOut = await P.settle(board, defs, {project});
    assert.equal(settleOut.state, "current", "pour warm-up settled");
    const pourWarmStats = await rpc("__stats");
    assert.ok(pourWarmStats.contextCalls >= 1 && pourWarmStats.newCompiled >= 1 && pourWarmStats.signalEnvRebuilds >= 1 && pourWarmStats.ccMapRebuilds >= 1,
      "pour warm-up instrumentation must observe initial compile and index builds: " + JSON.stringify(pourWarmStats));
    checkColdCopper("pour warm-up", project, board, defs);
    compareOracle("pour warm-up", await rpc("__inspect"));

    const steps = mutationSteps(S, fn => host.edit(fn));
    let pureCount = 0;
    for (const step of steps) {
      await rpc("__statsReset");
      const sentBefore = outgoingRefills.length;
      step.run();
      settleOut = await P.settle(board, defs, {project});
      assert.equal(settleOut.state, "current", "pour settled: " + step.name);
      const stats = await rpc("__stats");
      const sentNow = outgoingRefills.slice(sentBefore);
      if (step.pureMove) {
        assert.ok(sentNow.length >= 1, step.name + ": expected pure move to trigger refill");
        const msg = sentNow.at(-1);
        assert.equal(msg.incremental, true, step.name + ": pure move must use incremental delta, not snapshot");
        assert.equal(msg.rescope, true, step.name + ": pure move must exercise rescope:true path");
        assertZeroRecompiles("live-pour-worker " + step.name, stats);
        pureCount++;
      }
      const insp = await rpc("__inspect");
      assert.equal(insp.inspectCreatedNewCompile, false, "live-pour-worker " + step.name + ": compiled rules must already be cached");
      compareOracle("live-pour-worker " + step.name, insp);
      checkColdCopper("live-pour-worker " + step.name, project, board, defs);
    }
    assert.equal(pureCount, 15, "all 15 pure moves verified on live-pour-worker");
    console.log("live-pour-worker rescope/refill: 0 recompiles across " + pureCount + " pure geometry moves; " + steps.length + " steps matched cold oracle 100%");
  } finally {
    P.live.reset();
    G.WaffleWorkerPool = savedPool;
  }
}

// ------------------------------------------------------------------ Suite 2: drc-worker mirror delta path
async function testDRCWorkerMirror() {
  const S = buildProject();
  const {project, board, defs} = S;
  const wires = [];

  function spawnDRCWorker(label) {
    const {port, rpc} = spawnWorker(`
      const {parentPort, workerData} = require("node:worker_threads");
      ${WORKER_HOOKS}
      globalThis.postMessage = msg => parentPort.postMessage(msg);
      new Function("require", "module", workerData)();
      globalThis.__testInstallHooks();
      parentPort.on("message", data => {
        if (globalThis.__testHandleRpc(data)) return;
        globalThis.onmessage({data});
      });
    `, WaffleDRCWorkerSource, data => wires.push({label, data}));
    return {client: WaffleLivePourClient.create(() => port), rpc};
  }

  const warm = spawnDRCWorker("warm");
  P.apply(board, defs, {project, reuse: false});
  const H = [], F = [];
  U.reset(); U.mark(project);
  const edit = fn => { U.checkpoint(H, F, U.mark(project)); fn(); J.record(project); };

  const key = v => JSON.stringify(Object.keys(v).sort().filter(k => k !== "detail").map(k => [k, v[k]]));
  const canonList = l => (l || []).filter(v => v.type !== "short").map(key).sort();

  async function runCheck(client, operation) {
    const version = J.documentVersions(board, project, true);
    const outer = [version.floor, version.outer, version.project, version.parameters, version.library, version.others].join("/");
    return client.check(board, defs, project, J, () => true, {
      operation, version, outer, preferences: {}, checkPours: true, seedOnline: true, budget: 30
    });
  }

  async function compareWithCold(label) {
    const cold = spawnDRCWorker("cold");
    try {
      const wOnline = await runCheck(warm.client, "online");
      const cOnline = await runCheck(cold.client, "online");
      assert.deepEqual(canonList(wOnline.violations), canonList(cOnline.violations), label + ": online violations differ from cold DRC worker");
      assert.deepEqual(canonList(wOnline.pours), canonList(cOnline.pours), label + ": pour findings differ from cold DRC worker");

      const wBatch = await runCheck(warm.client, "batch");
      const cBatch = await runCheck(cold.client, "batch");
      assert.deepEqual(canonList(wBatch.list), canonList(cBatch.list), label + ": batch violations differ from cold DRC worker");
      assert.deepEqual(canonList(wBatch.pours), canonList(cBatch.pours), label + ": batch pours differ from cold DRC worker");

      const wReport = await runCheck(warm.client, "report");
      const cReport = await runCheck(cold.client, "report");
      assert.deepEqual(canonList(wReport.result?.violations), canonList(cReport.result?.violations), label + ": report violations differ from cold DRC worker");
      return {wOnline, wBatch, wReport};
    } finally {
      cold.client.close();
    }
  }

  try {
    // Warm-up online + batch + report checks on persistent worker.
    await compareWithCold("drc warm-up");
    const drcWarmStats = await warm.rpc("__stats");
    assert.ok(drcWarmStats.contextCalls >= 1 && drcWarmStats.newCompiled >= 1 && drcWarmStats.signalEnvRebuilds >= 1 && drcWarmStats.ccMapRebuilds >= 1,
      "drc warm-up instrumentation must observe initial compile and index builds: " + JSON.stringify(drcWarmStats));
    compareOracle("drc warm-up", await warm.rpc("__inspect"));

    const steps = mutationSteps(S, edit);
    let pureCount = 0;
    for (const step of steps) {
      wires.length = 0;
      await warm.rpc("__statsReset");
      step.run();
      P.apply(board, defs, {project, reuse: true});
      J.record(project);
      await compareWithCold("drc-worker " + step.name);
      const stats = await warm.rpc("__stats");
      const warmMsgs = wires.filter(w => w.label === "warm").map(w => w.data);
      if (step.pureMove) {
        assert.ok(!warmMsgs.some(m => m.type === "reset"), step.name + ": persistent DRC mirror unexpectedly reset");
        assert.ok(warmMsgs.some(m => m.type === "drc" && m.incremental), step.name + ": expected incremental drc delta");
        assertZeroRecompiles("drc-worker " + step.name, stats);
        pureCount++;
      }
      const insp = await warm.rpc("__inspect");
      assert.equal(insp.inspectCreatedNewCompile, false, "drc-worker " + step.name + ": compiled rules must already be cached");
      compareOracle("drc-worker " + step.name, insp);
    }
    assert.equal(pureCount, 15, "all 15 pure moves verified on drc-worker");
    console.log("drc-worker mirror: 0 recompiles across " + pureCount + " pure geometry moves; " + steps.length + " steps matched cold worker & oracle 100%");
  } finally {
    warm.client.close();
  }
}

// ------------------------------------------------------------------ Suite 3: mirror documentVersions, versions lifecycle, refill throw resilience & store forwarding
async function testMirrorLifecycleAndThrowResilience() {
  const S = buildProject();
  const {project, board, sch, defs} = S;

  // 1. Verify membersRead key sorting & store forwarding in rules.js / signals.js / design-query-context.js.
  {
    const c = R.compiled(board, {defs, project});
    assert.equal(c.members(["clearance", "width"]), c.members(["width", "clearance"]),
      "compiled.members caches across differently ordered type lists");

    const xsProject = structuredClone(project);
    const xsBoard = xsProject.documents.find(d => d.kind === "pcb");
    xsProject.signals.signals.push({
      id: "sig-xs", name: "XS_SIG", kind: "single", legs: [{nets: ["SIG"]}],
      paths: [{name: "P_SIG", from: {part: "p-r1", pin: "2"}, to: {part: "p-r2", pin: "1"}, nets: ["SIG"]}]
    });
    let storeReads = 0;
    const probeStore = {
      root: () => xsProject,
      outer: () => 1,
      libraryVersion: () => 1,
      documentVersions: (d, p) => { storeReads++; return d && p === xsProject ? {seq: 1, floor: 1, items: 1, outer: 1, pours: 0, project: 1, parameters: 0, library: 1, others: "1,0"} : null; },
      recordedChanges: () => ({seq: 1, ids: null, items: null}),
      recordedSides: () => ({seq: 1, sides: null})
    };
    const xs = WaffleSignals.xsView(xsBoard, xsProject, {store: probeStore});
    assert.ok(xs.xSignals.some(x => x.name === "P_SIG"), "xsView resolves stored xSignal");
    assert.ok(storeReads > 0, "xsView forwards {store} into signals model");

    const xsRules = structuredClone(R.stored(xsBoard, xsProject));
    for (const r of xsRules.list) if (r.type === "width") r.priority = (r.priority || 1) + 1;
    xsRules.list.unshift({...xsRules.list.find(r => r.type === "width"), id: "w-xs-probe", name: "XSWidthProbe", priority: 1, scope: Q.selector("xsignal", "P_SIG"), min: 0.4, preferred: 0.4, max: 1.0});
    const beforeDrcReads = storeReads;
    const drcOut = R.drc(xsBoard, defs, xsRules, {project: xsProject, types: ["width"], store: probeStore});
    assert.ok(storeReads > beforeDrcReads, "WaffleRules.drc forwards options.store into compile() and pathGroups()");
    assert.ok(drcOut.violations.some(v => v.ruleId === "w-xs-probe"), "xsignal scope via drc resolves stored path with forwarded store");
  }

  // 2. Verify live-pour-worker document replacement, versions lifecycle, and refill() throw resilience.
  const workerCode = readFileSync(resolve(app, "packages/pcb-pours/live-pour-worker.js"), "utf8");
  const bootstrap = `
    const {parentPort, workerData:{app, workerCode}} = require("node:worker_threads");
    const {readFileSync} = require("node:fs");
    const {resolve} = require("node:path");
    globalThis.importScripts = (...files) => {
      for (const file of files) new Function("require", "module", readFileSync(resolve(app, "packages", "pcb-pours", file), "utf8"))();
    };
    globalThis.postMessage = data => parentPort.postMessage(data);
    let drcGate = null, drcCheckCalls = 0;
    globalThis.WaffleDRCWorker = {
      rememberEnclosure() {},
      forget() {},
      async check(project, doc, defs, request, changes, stopped) {
        drcCheckCalls++;
        if (request.hold) await new Promise(ok => { drcGate = ok; });
        return {violations: [], mode: "mock", stopped: stopped()};
      }
    };
    new Function("require", "module", workerCode)();
    // Load the real worker module stack using the worker's own translator-worker-modules manifest,
    // without setting WaffleDRCWorker so live-pour-worker's load() populates every module.
    {
      const savedDRC = globalThis.WaffleDRCWorker;
      globalThis.WaffleDRCWorker = undefined;
      globalThis.importScripts("../../translator-worker-modules.js");
      globalThis.importScripts(...globalThis.WaffleTranslatorWorkerModules["polygon-pour"].map(p => "../../" + p));
      globalThis.WaffleDRCWorker = savedDRC;
    }
    parentPort.on("message", data => {
      if (data.type === "__inspectMirror") {
        const U = globalThis.WaffleJournal, E = globalThis.WaffleEditSummary;
        const proj = U.root(), b = proj.documents[0], s = proj.documents[1];
        const defs = new Map((proj.library || []).map(d => [d.id, d]));
        const cursor = E.cursor(b, {store: U, project: proj});
        const comp = globalThis.WaffleRules.compiled(b, {defs, project: proj, store: U});
        const r2Bypass = comp.byType.clearance.find(r => r.id === "cl-cc")?.m1({kind: "pad", layer: "Top", net: "VCC", component: "R2", ref: "R2"}) || false;
        parentPort.postMessage({
          id: data.id, type: "__rpc",
          result: {
            boardV: U.documentVersions(b, proj, true),
            schV: s ? U.documentVersions(s, proj, true) : null,
            stampText: cursor?.stamp?.text || null,
            outer: U.outer(),
            seq: U.recordedChanges(b, null).seq,
            changesFromSeq: data.since != null ? [...(U.recordedChanges(b, data.since).ids || [])] : null,
            drcCheckCalls,
            r2Bypass
          }
        });
        return;
      }
      if (data.type === "__releaseDrc") { if (drcGate) { const fn = drcGate; drcGate = null; fn(); } parentPort.postMessage({id: data.id, type: "__rpc", result: true}); return; }
      if (data.type === "__armRefillThrow") {
        const origHeld = globalThis.WafflePolygonPour._internal.heldRules;
        globalThis.WafflePolygonPour._internal.heldRules = (...args) => {
          globalThis.WafflePolygonPour._internal.heldRules = origHeld;
          throw Error("injected refill failure");
        };
        parentPort.postMessage({id: data.id, type: "__rpc", result: true});
        return;
      }
      globalThis.onmessage({data});
    });
  `;

  const {worker: w, rpc, port} = spawnWorker(bootstrap, {app, workerCode});
  const posted = [];
  port.onmessage = ({data}) => posted.push(data);
  const send = msg => w.postMessage(msg);
  const settle = () => new Promise(ok => setTimeout(ok, 15));

  try {
    const {documents, library, ...projFields} = structuredClone(project);
    const {items: bItems, pcbDrawing, ...bFields} = documents.find(d => d.kind === "pcb");
    const {items: sItems, ...sFields} = documents.find(d => d.kind === "schematic");

    // Load initial snapshot (without running drc yet -> versions === null).
    send({type: "reset", fields: projFields, board: 0});
    send({type: "document", index: 0, fields: bFields, drawing: null});
    send({type: "items", index: 0, rows: bItems});
    send({type: "document", index: 1, fields: sFields, drawing: null});
    send({type: "items", index: 1, rows: sItems});
    send({type: "definitions", rows: library});
    await settle();

    const snap1 = await rpc("__inspectMirror");
    assert.equal(snap1.r2Bypass, false, "initially R1 (p-r2) is not in Bypass");

    // Replace schematic document with SAME 1 batch of items, editing sch-r2 Component Class -> Bypass.
    const sItemsEdited = sItems.map(i => i.id === "sch-r2" ? {...i, parameters: {...i.parameters, "Component Class": "Bypass"}} : i);
    send({type: "document", index: 1, fields: sFields, drawing: null});
    send({type: "items", index: 1, rows: sItemsEdited});
    await settle();
    const snap2 = await rpc("__inspectMirror");
    assert.notEqual(snap2.stampText, snap1.stampText, "document replacement + 1-batch items must not collide stamp.text");
    assert.ok(snap2.schV.items > snap1.schV.items && snap2.schV.outer > snap1.schV.outer, "schematic docMeta slot counters never reset to 0");
    assert.ok(snap2.boardV.outer > snap1.boardV.outer, "documentVersions(board) reflects outerVer when versions === null");
    assert.equal(snap2.r2Bypass, true, "compiled rules recompile on schematic replacement without PCB item edits");

    // Replace schematic document with 0 items (no items message).
    send({type: "document", index: 1, fields: sFields, drawing: null});
    await settle();
    const snap3 = await rpc("__inspectMirror");
    assert.notEqual(snap3.stampText, snap2.stampText, "empty document replacement must not collide stamp.text");
    assert.ok(snap3.schV.outer > snap2.schV.outer && snap3.boardV.outer > snap2.boardV.outer, "empty document replacement advances outer counters");

    // Cancelled drc does NOT overwrite versions; mutating messages clear stale versions.
    const v1 = {seq: 0, floor: 1, outer: 42, meanders: 2, project: 50, parameters: 2, library: 30, pours: 40, others: "1,0"};
    const vBad = {seq: 0, floor: 1, outer: 99, meanders: 0, project: 99, parameters: 99, library: 99, pours: 99, others: "99,99"};
    send({type: "drc", id: 101, operation: "online", incremental: true, from: 0, version: v1, hold: true});
    await until(() => posted.some(m => m.type === "started" && m.id === 101), "drc 101 started");
    send({type: "drc", id: 102, operation: "online", incremental: true, from: 1, version: vBad});
    send({type: "cancel", id: 102});
    await rpc("__releaseDrc");
    await until(() => posted.some(m => m.type === "result" && m.id === 101), "drc 101 finished");
    const afterCancel = await rpc("__inspectMirror");
    assert.equal(afterCancel.boardV.outer, 40, "cancelled drc 102 did not overwrite versions from drc 101");
    assert.equal(afterCancel.boardV.project, 50);
    assert.equal(afterCancel.drcCheckCalls, 1, "cancelled drc 102 skipped check");

    // Mutating messages after drc clear stale versions instead of being shadowed by v1.
    send({type: "project", fields: projFields});
    await settle();
    const afterProj = await rpc("__inspectMirror");
    assert.notEqual(afterProj.boardV.outer, 40, "project mutation clears stale versions");
    assert.notEqual(afterProj.boardV.project, 50, "project mutation clears stale versions.project");
    assert.notEqual(afterProj.stampText, afterCancel.stampText, "project mutation changes stampText");

    send({type: "drc", id: 103, operation: "online", incremental: true, from: 1, version: v1});
    await until(() => posted.some(m => m.type === "result" && m.id === 103), "drc 103 finished");
    send({type: "fields", index: 0, fields: bFields});
    await settle();
    const afterFields = await rpc("__inspectMirror");
    assert.notEqual(afterFields.boardV.outer, 40, "fields mutation clears stale versions");

    send({type: "drc", id: 104, operation: "online", incremental: true, from: 1, version: v1});
    await until(() => posted.some(m => m.type === "result" && m.id === 104), "drc 104 finished");
    send({type: "document", index: 1, fields: sFields, drawing: null});
    await settle();
    const afterDoc = await rpc("__inspectMirror");
    assert.notEqual(afterDoc.boardV.outer, 40, "document mutation clears stale versions");

    send({type: "drc", id: 1045, operation: "online", incremental: true, from: 1, version: v1});
    await until(() => posted.some(m => m.type === "result" && m.id === 1045), "drc 1045 finished");
    send({type: "items", index: 1, rows: sItems});
    await settle();
    const afterSchItems = await rpc("__inspectMirror");
    assert.notEqual(afterSchItems.boardV.outer, 40, "non-board items mutation clears stale versions");

    send({type: "drc", id: 105, operation: "online", incremental: true, from: 1, version: v1});
    await until(() => posted.some(m => m.type === "result" && m.id === 105), "drc 105 finished");
    send({type: "definitions", rows: []});
    await settle();
    const afterDefs = await rpc("__inspectMirror");
    assert.notEqual(afterDefs.boardV.outer, 40, "definitions mutation clears stale versions");
    assert.notEqual(afterDefs.boardV.library, 30, "definitions mutation clears stale versions.library");

    // Refill + accept clears stale versions too.
    send({type: "refill", id: 106, known: [], failed: {}, incremental: false, sameBoard: false});
    await until(() => posted.some(m => m.type === "result" && m.id === 106), "refill 106 finished");
    send({type: "drc", id: 107, operation: "online", incremental: true, from: 1, version: v1});
    await until(() => posted.some(m => m.type === "result" && m.id === 107), "drc 107 finished");
    send({type: "accept", id: 106});
    await settle();
    const afterAccept = await rpc("__inspectMirror");
    assert.notEqual(afterAccept.boardV.pours, 40, "accept mutation clears stale versions");

    // Refill throw resilience: exception mid-refill before area.changedItems = new Set() must not freeze journal or crash next drc.
    await rpc("__armRefillThrow");
    send({type: "refill", id: 201, known: [], failed: {}, incremental: false, sameBoard: false});
    await until(() => posted.some(m => m.type === "result" && m.id === 201), "failed refill posted result");
    const errRes = posted.find(m => m.type === "result" && m.id === 201);
    assert.match(errRes.error || "", /injected refill failure/);

    const seqBeforeEdit = (await rpc("__inspectMirror")).seq;
    const editedTrack = {...bItems.find(i => i.id === "trk-sig"), width: 0.33};
    send({type: "replace", rows: [editedTrack]});
    await settle();
    const afterThrowEdit = await rpc("__inspectMirror", {since: seqBeforeEdit});
    assert.ok(afterThrowEdit.seq > seqBeforeEdit, "journal position still advances after mid-refill throw");
    assert.deepEqual(afterThrowEdit.changesFromSeq, ["trk-sig"], "edited() still records changed item after mid-refill throw");

    send({type: "drc", id: 202, operation: "online", incremental: true, from: 2, version: v1});
    await until(() => posted.some(m => m.type === "result" && m.id === 202), "drc after failed refill succeeded");
    assert.ok(!posted.find(m => m.type === "result" && m.id === 202).error, "next drc after failed refill did not crash");

    console.log("mirror lifecycle & throw resilience: PASS");
  } finally {
    await w.terminate();
  }

  // 3. compileStands skips signals/classes on non-part edits & narrow FROZEN_READS;
  //    membership avoids full net refresh on track/via deletes and pure part moves;
  //    edit-summary shares stored membership tables across stored {rules, compiled}.
  {
    const K = R.kit, E = WaffleEditSummary;
    const S2 = buildProject();
    const {project: p2, board: b2, defs: d2} = S2;
    p2.signals.signals.push({id: "sig-keep", name: "KEEP_SIG", kind: "single", legs: [{nets: ["SIG"]}]});
    const r1 = b2.items.find(i => i.id === "p-r1");
    const uPcb = {id: "p-u-pcb", kind: "part", def: "std-r", ref: "U_PCB", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {"1": "GND"}, parameters: {MaxW: "0.35 mm"}};
    b2.items.push(uPcb);
    PR.edit(p2, book => {
      const wBase = book.list.find(r => r.type === "width");
      book.list.push(
        {...structuredClone(wBase), id: "w-sig-keep", name: "w-sig-keep", priority: 1, scope: Q.selector("signal", "KEEP_SIG"), min: 0.15, preferred: 0.2, max: 1},
        {...structuredClone(wBase), id: "w-pol-keep", name: "w-pol-keep", priority: 1, scope: {languageVersion: 1, source: 'track where polarity = "+"'}, min: 0.15, preferred: 0.2, max: 1},
        {...structuredClone(wBase), id: "w-ref-u", name: "w-ref-u", priority: 1, scope: WaffleDesignQuery.bind("track where width < U_PCB.MaxW", WaffleDesignQuery.context(p2, b2)).record, min: 0.15, preferred: 0.2, max: 1}
      );
    });
    U.reset(); J.touch(p2); J.sync(p2);
    const c0 = R.compiled(b2, {defs: d2, project: p2});
    const origSignals = WaffleSignals, origCC = WaffleComponentClasses;
    let envCalls = 0, ccCalls = 0;
    WaffleSignals = {...origSignals, scopeEnv(...a) { envCalls++; return origSignals.scopeEnv.apply(this, a); }};
    WaffleComponentClasses = {...origCC, map(...a) { ccCalls++; return origCC.map.apply(this, a); }};
    try {
      const trk = b2.items.find(i => i.id === "trk-sig");
      trk.points = [[5, 7], [20, 7]];
      J.touch(p2); J.sync(p2);
      const c1 = R.compiled(b2, {defs: d2, project: p2});
      assert.equal(c1, c0, "non-part edit keeps compiled rules across signal, polarity, and item-scalar scopes");
      assert.deepEqual([envCalls, ccCalls], [0, 0], "compileStands skips signalsOf and classesOf when no part changed");

      uPcb.parameters = {...uPcb.parameters, MaxW: "0.25 mm"};
      J.touch(p2); J.sync(p2);
      const c2 = R.compiled(b2, {defs: d2, project: p2});
      assert.notEqual(c2, c1, "editing referenced item U_PCB invalidates scalar-reference compile");
    } finally {
      WaffleSignals = origSignals;
      WaffleComponentClasses = origCC;
    }

    // membership: no full net refresh on track deletion or pure part x/y move; digest memoized.
    const table = K.membership(["clearance", "width"], {boxes: true});
    let comp = R.compiled(b2, {defs: d2, project: p2}), netCalls = 0;
    const counted = () => ({...comp, members: types => { const m = comp.members(types); return {...m, net: n => { netCalls++; return m.net(n); }}; }});
    table.update(b2, counted(), null);
    const fullDig = table.digest(), setsDig = table.digest("sets");
    assert.equal(table.digest(), fullDig); assert.equal(table.digest("sets"), setsDig);
    netCalls = 0;
    const doomed = b2.items.find(i => i.id === "trk-dp");
    b2.items.splice(b2.items.indexOf(doomed), 1);
    table.update(b2, counted(), {ids: new Set([doomed.id]), items: new Map()});
    assert.equal(netCalls, 0, "deleting a track does not refresh all board nets");
    r1.x += 2; r1.y -= 1;
    table.update(b2, counted(), {ids: new Set([r1.id]), items: new Map([[r1.id, r1]])});
    assert.equal(netCalls, 0, "pure part move does not refresh all board nets");
    r1.pinNets = {...r1.pinNets, "1": "VCC"};
    table.update(b2, counted(), {ids: new Set([r1.id]), items: new Map([[r1.id, r1]])});
    assert.ok(netCalls > 1, "part pinNets change refreshes nets");
    const c1Item = b2.items.find(i => i.id === "p-c1");
    b2.items.splice(b2.items.indexOf(c1Item), 1);
    netCalls = 0;
    table.update(b2, counted(), {ids: new Set([c1Item.id]), items: new Map()});
    assert.ok(netCalls > 1, "deleting a part refreshes nets");

    // edit-summary: stored {rules, compiled} shares one membership table with bare scope(types).
    U.reset(); J.touch(p2); J.sync(p2);
    E.reset(b2);
    const cur0 = E.cursor(b2, {project: p2});
    b2.items.find(i => i.id === "trk-pwr").width = 0.31;
    J.touch(p2); J.sync(p2);
    const sum = E.of(b2, cur0, {defs: d2, project: p2});
    const stored = R.stored(b2, p2);
    const su0 = E.stats().scopeUpdates;
    const a0 = sum.scope(["clearance", "width"]);
    const a1 = sum.scope(["clearance", "width"], {rules: stored});
    const a2 = sum.scope(["clearance", "width"], {rules: stored, compiled: comp});
    assert.equal(E.stats().scopeUpdates - su0, 1, "stored {rules} and {rules, compiled} share one membership table");
    assert.equal(a1, a0); assert.equal(a2, a0);
    sum.scope(["clearance", "width"], {rules: structuredClone(stored)});
    assert.equal(E.stats().scopeUpdates - su0, 2, "distinct custom rules object uses separate |given table");
  }
}

require("../support/async-suite.cjs")(async () => {
  await testPourWorkerRescope();
  await testDRCWorkerMirror();
  await testMirrorLifecycleAndThrowResilience();
  console.log("worker-rule-compile: PASS");
});
