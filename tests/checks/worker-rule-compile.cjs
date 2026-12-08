"use strict";
// Rule mirrors in live-pour-worker.js and drc-worker.js keep compiled rules and their derived indexes
// (compiled, signalEnv, component-classes map, design-query indexes) across item deltas under scoped
// rules without busting WeakMap caches.
// Run: node tests/checks/worker-rule-compile.cjs
if (!globalThis.process?.versions?.node) return; // Worker threads are unavailable in the JSC test shim.

const assert = require("node:assert/strict");
const {Worker} = require("node:worker_threads");
const {readFileSync} = require("node:fs");
const {resolve} = require("node:path");
const {appFileFrom} = require("../support/app-source-paths.cjs");

const root = process.argv[2] ? resolve(process.argv[2]) : resolve(__dirname, "../..");
const app = resolve(root, "app");
new Function(readFileSync(resolve(app, "translator-worker-modules.js"), "utf8"))();
for (const file of [
  ...WaffleTranslatorWorkerModules["polygon-pour"],
  "parts.js", "viastack.js", "rooms.js", "undo-store.js", "live-pour-client.js", "drc-pours.js"
]) require(appFileFrom(app, file));
require(resolve(app, "drc-worker-source.js"));

const G = globalThis;
const A = Waffle, P = WafflePolygonPour, R = WaffleRules, PR = WaffleProjectRules, Q = WaffleDesignQueryRecord, U = WaffleUndoStore;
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
      const project = globalThis.WaffleUndoStore?.root?.();
      const doc = project?.documents?.find(d => d.kind === "pcb");
      const defs = capturedDefs || new Map((project?.library || []).map(d => [d.id, d]));
      const before = {...stats};
      const kept = globalThis.WaffleRules.compiled(doc, {defs, project});
      const after = {...stats};
      const inspectCreatedNewCompile = after.contextCalls > before.contextCalls || after.newCompiled > before.newCompiled;
      const keptDigest = digest(doc, defs, kept);
      let coldDigest;
      paused = true;
      const savedStore = globalThis.WaffleUndoStore, savedSummary = globalThis.WaffleEditSummary;
      try {
        const coldProject = structuredClone(project);
        const coldDoc = coldProject.documents.find(d => d.kind === "pcb");
        const coldDefs = new Map((coldProject.library || []).map(d => [d.id, d]));
        globalThis.WaffleUndoStore = undefined;
        if (savedSummary) globalThis.WaffleEditSummary = {...savedSummary, cursor: () => null};
        globalThis.WaffleSignals.attach(coldProject);
        const cold = globalThis.WaffleRules.compiled(coldDoc, {defs: coldDefs, project: coldProject});
        coldDigest = digest(coldDoc, coldDefs, cold);
      } finally {
        globalThis.WaffleUndoStore = savedStore;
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
    {id: "sch-r1", kind: "part", def: "std-r", ref: "R1", x: 0, y: 0, angle: 0},
    {id: "sch-r2", kind: "part", def: "std-r", ref: "R2", x: 10, y: 0, angle: 0},
    {id: "sch-dir", kind: "directive", net: "DATA_P", x: 5, y: 5, signal: "BUS_DATA", polarity: 1, tags: ["HighSpeed"], netClass: "Power"},
    {id: "sch-wire", kind: "wire", net: "SIG", points: [[0, 0], [10, 0]]}
  );

  const board = project.documents.find(d => d.kind === "pcb");
  board.outline = rect(0, 0, 50, 40);
  board.rooms = [{id: "room-east", name: "East", points: rect(24, 0, 50, 40)}];
  board.componentClasses = {Bypass: ["C1"], Critical: ["R1"]};
  board.items.push(
    {id: "p-r1", kind: "part", def: "std-r", ref: "R1", x: 8, y: 12, angle: 0, layer: "Top", pinNets: {"1": "GND", "2": "SIG"}, parameters: {"Component Class": "LoadParts", Value: "10k"}},
    {id: "p-r2", kind: "part", def: "std-r", ref: "R2", x: 30, y: 12, angle: 0, layer: "Top", pinNets: {"1": "DATA_P", "2": "VCC"}, parameters: {"Component Class": "LoadParts", Value: "10k"}},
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
        if (idx >= 0) { board.items.splice(idx, 1); P.strip(board, ["poly-added"]); }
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
      name: "schematic directive & wire edit",
      run: () => applyEdit(() => {
        const dir = sch.items.find(i => i.id === "sch-dir");
        dir.signal = "BUS_ALT"; dir.net = "SIG";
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
    require("node:fs");
    new Function("require", "module", readFileSync(resolve(app, "packages", "pcb-pours", "live-pour-worker.js"), "utf8"))();
    parentPort.on("message", data => {
      if (globalThis.__testHandleRpc(data)) return;
      globalThis.onmessage({data});
    });
  `;

  G.WaffleWorkerPool = {
    script(name) {
      assert.equal(name, "packages/pcb-pours/live-pour-worker.js");
      const w = workerInstance = new Worker(bootstrap, {eval: true, workerData: {app}});
      rpc = rpcHelper(w);
      const port = {
        postMessage(data) {
          if (data.type === "refill") outgoingRefills.push({incremental: !!data.incremental, rescope: !!data.rescope, sameBoard: !!data.sameBoard});
          w.postMessage(data);
        },
        terminate() { return w.terminate(); }
      };
      w.on("message", data => { if (data?.type !== "__rpc") port.onmessage?.({data}); });
      w.on("error", e => port.onerror?.(e));
      return port;
    }
  };

  P.apply(board, defs, {project, reuse: false});
  U.reset(); U.mark(project);
  let revision = 0;
  const listeners = new Set(), previous = [], future = [];
  const emit = source => { revision++; for (const fn of listeners) fn({source}); };
  const host = {
    project: () => project, doc: () => board, defs: () => defs, revision: () => revision,
    on(name, fn) { if (name === "change") listeners.add(fn); },
    info() {},
    edit(fn) { U.checkpoint(previous, future, U.mark(project)); fn(); U.record(project); emit(); },
    derive(fn) { fn(); U.record(project); emit("pours"); }
  };

  try {
    P.live.setMode("live");
    P.live.attach(host);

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
    const worker = new Worker(`
      const {parentPort, workerData} = require("node:worker_threads");
      ${WORKER_HOOKS}
      globalThis.postMessage = msg => parentPort.postMessage(msg);
      new Function("require", "module", workerData)();
      globalThis.__testInstallHooks();
      parentPort.on("message", data => {
        if (globalThis.__testHandleRpc(data)) return;
        globalThis.onmessage({data});
      });
    `, {eval: true, workerData: WaffleDRCWorkerSource});
    const rpc = rpcHelper(worker);
    const port = {
      postMessage(data) { wires.push({label, data}); worker.postMessage(data); },
      terminate() { return worker.terminate(); }
    };
    worker.on("message", data => { if (data?.type !== "__rpc") port.onmessage?.({data}); });
    worker.on("error", e => port.onerror?.(e));
    return {client: WaffleLivePourClient.create(() => port), rpc};
  }

  const warm = spawnDRCWorker("warm");
  P.apply(board, defs, {project, reuse: false});
  const H = [], F = [];
  U.reset(); U.mark(project);
  const edit = fn => { U.checkpoint(H, F, U.mark(project)); fn(); U.record(project); };

  const key = v => JSON.stringify(Object.keys(v).sort().filter(k => k !== "detail").map(k => [k, v[k]]));
  const canonList = l => (l || []).filter(v => v.type !== "short").map(key).sort();

  async function runCheck(client, operation) {
    const version = U.documentVersions(board, project, true);
    const outer = [version.floor, version.outer, version.project, version.parameters, version.library].join("/");
    return client.check(board, defs, project, U, () => true, {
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
      U.record(project);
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

(async () => {
  await testPourWorkerRescope();
  await testDRCWorkerMirror();
  console.log("worker-rule-compile: PASS");
})().catch(e => { console.error(e); process.exitCode = 1; });
