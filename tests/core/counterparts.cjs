"use strict";
// Kernel Level 3 counterparts (app/kernel/model/counterparts.js): standalone kernel execution,
// API separation from shell crossprobe.js, repeated channels, multi-board, unlinked parts,
// caller-supplied cacheKey + WaffleKernelHost port/version invalidation, and worker query-selection parity.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

// 1. Standalone kernel execution: zero WaffleNavCommon, WaffleNavHost, WaffleMultichannel, WaffleSchObjects, WafflePCBDraw.
assert.equal(globalThis.WaffleNavCommon, undefined);
assert.equal(globalThis.WaffleNavHost, undefined);
require(appFile("kernel-host.js"));
require(appFile("model.js"));
require(appFile("hierarchy.js"));
require(appFile("counterparts.js"));

const A = Waffle, H = WaffleHierarchy, M = WaffleCounterparts, Host = WaffleKernelHost;
const defsOf = p => new Map(p.library.map(d => [d.id, d]));

const resDef = {
  id: "def-r", name: "R",
  symbol: {pins: [{number: "1", x: -4, y: 0}, {number: "2", x: 4, y: 0}], shapes: [{kind: "rect", x: -2, y: -1, w: 4, h: 2}]},
  footprint: {pads: [{number: "1", x: -1, y: 0, w: 0.8, h: 0.8}, {number: "2", x: 1, y: 0, w: 0.8, h: 0.8}], shapes: []}
};

// Build a project with repeated channels (Repeat(CH,1,3)), two boards, and both linked & unlinked parts.
function buildMultiChannelMultiBoardProject() {
  const p = A.project("CounterpartsParity", [resDef]);
  const top = p.documents[0];
  top.id = "sch-top"; top.name = "Top";
  const ch = A.sheet("schematic", "Channel");
  ch.id = "sch-ch";
  const boardA = p.documents[1];
  boardA.id = "pcb-a"; boardA.name = "Board A";
  const boardB = A.sheet("pcb", "Board B");
  boardB.id = "pcb-b";
  p.documents = [top, ch, boardA, boardB];
  p.rules = {list: [{type: "ercNetScope", enabled: true, scope: {languageVersion: 1, source: "object"}, netScope: "hierarchical"}]};
  A.attachProject(p);

  top.items.push(
    {id: "sym-ch", kind: "sheetsymbol", name: "Repeat(CH,1,3)", sheet: ch.id, x: 20, y: 0, w: 20, h: 20,
      entries: [{id: "e-in", name: "Repeat(SIG_IN)", side: "left", offset: 10}]},
    {id: "top-r1", kind: "part", def: "def-r", ref: "R1", x: 0, y: 30, angle: 0}, // unlinked root R1
    {id: "top-r-only-b", kind: "part", def: "def-r", ref: "R9", x: 0, y: 40, angle: 0}, // unlinked, only on Board B
    {id: "top-w-b", kind: "wire", points: [[4, 40], [10, 40]]},
    {id: "top-nl-b", kind: "netlabel", text: "AUX_B", x: 10, y: 40}
  );
  ch.items.push(
    {id: "ch-r1", kind: "part", def: "def-r", ref: "R1", link: "lk-r1", x: 10, y: 10, angle: 0}, // linked channel part
    {id: "ch-r2", kind: "part", def: "def-r", ref: "R2", x: 25, y: 10, angle: 0}, // unlinked channel part
    {id: "ch-w-in", kind: "wire", points: [[6, 10], [0, 10]]},
    {id: "ch-port-in", kind: "port", text: "SIG_IN", io: "input", x: 0, y: 10},
    {id: "ch-nl-in", kind: "netlabel", text: "SIG_IN", x: 3, y: 10},
    {id: "ch-w-gnd", kind: "wire", points: [[14, 10], [18, 10]]},
    {id: "ch-pwr-gnd", kind: "power", text: "GND", x: 18, y: 10}
  );

  const insts = H.instances(p).instances.filter(i => i.doc.id === ch.id);
  assert.equal(insts.length, 3, "three repeated channel instances");
  const [i1, i2, i3] = insts;

  // Board A holds root R1 (unlinked), all 3 linked channel R1_CH1..3, all 3 unlinked R2_CH1..3, and channel tracks.
  boardA.items.push(
    {id: "pa-root-r1", kind: "part", def: "def-r", ref: "R1", x: 5, y: 5, angle: 0},
    {id: "pa-r1-1", kind: "part", def: "def-r", ref: "R1_CH1", link: "lk-r1@" + i1.id, x: 10, y: 10, angle: 0, pinNets: {1: "SIG_IN_CH1", 2: "GND"}},
    {id: "pa-r1-2", kind: "part", def: "def-r", ref: "R1_CH2", link: "lk-r1@" + i2.id, x: 20, y: 10, angle: 0, pinNets: {1: "SIG_IN_CH2", 2: "GND"}},
    {id: "pa-r1-3", kind: "part", def: "def-r", ref: "R1_CH3", link: "lk-r1@" + i3.id, x: 30, y: 10, angle: 0, pinNets: {1: "SIG_IN_CH3", 2: "GND"}},
    {id: "pa-r2-1", kind: "part", def: "def-r", ref: "R2_CH1", x: 10, y: 20, angle: 0},
    {id: "pa-r2-2", kind: "part", def: "def-r", ref: "R2_CH2", x: 20, y: 20, angle: 0},
    {id: "pa-r2-3", kind: "part", def: "def-r", ref: "R2_CH3", x: 30, y: 20, angle: 0},
    {id: "pa-tr-1", kind: "track", layer: "Top", width: 0.2, net: "SIG_IN_CH1", points: [[9, 10], [5, 10]]},
    {id: "pa-tr-2", kind: "track", layer: "Top", width: 0.2, net: "SIG_IN_CH2", points: [[19, 10], [15, 10]]},
    {id: "pa-tr-3", kind: "track", layer: "Top", width: 0.2, net: "SIG_IN_CH3", points: [[29, 10], [25, 10]]},
    {id: "pa-tr-gnd", kind: "track", layer: "Top", width: 0.3, net: "GND", points: [[11, 10], [31, 10]]}
  );
  // Board B holds unlinked R9, track AUX_B, and a secondary copy of R1_CH2 + GND track.
  boardB.items.push(
    {id: "pb-r9", kind: "part", def: "def-r", ref: "R9", x: 50, y: 50, angle: 0},
    {id: "pb-r1-2", kind: "part", def: "def-r", ref: "R1_CH2", link: "lk-r1@" + i2.id, x: 60, y: 50, angle: 0},
    {id: "pb-tr-aux", kind: "track", layer: "Top", width: 0.2, net: "AUX_B", points: [[50, 50], [55, 50]]},
    {id: "pb-tr-gnd", kind: "track", layer: "Top", width: 0.3, net: "GND", points: [[60, 50], [65, 50]]}
  );
  return {p, top, ch, boardA, boardB, defs: defsOf(p), insts: [i1, i2, i3]};
}

{
  const {p, top, ch, boardA, boardB, defs, insts: [i1, i2, i3]} = buildMultiChannelMultiBoardProject();

  // Box geometry works without WaffleNavCommon loaded.
  const box = M.netObjects(boardA, defs, "SIG_IN_CH2").box;
  assert.ok(Array.isArray(box) && box.every(Number.isFinite) && box[0] <= 15 && box[2] >= 19.4, "pure kernel itemBox/unionBox without nav-common");

  // Repeated channels: linked part + pin + net resolution with instanceId.
  const r1Sch = ch.items.find(i => i.id === "ch-r1");
  const r2Sch = ch.items.find(i => i.id === "ch-r2");
  assert.deepEqual(M.resolve(p, defs, ch.id, {...M.targetAt(ch, defs, r1Sch, null), instanceId: i3.id}).ids, ["pa-r1-3"]);
  const backFromCh2 = M.resolve(p, defs, boardA.id, M.targetAt(boardA, defs, boardA.items.find(i => i.id === "pa-r1-2"), null));
  assert.deepEqual([backFromCh2.docId, backFromCh2.ids, backFromCh2.instanceId], [ch.id, ["ch-r1"], i2.id]);
  const wireTarget = M.targetAt(ch, defs, ch.items.find(i => i.id === "ch-w-in"), null);
  assert.equal(wireTarget.net, "SIG_IN");
  assert.deepEqual(M.netCandidates(p, defs, ch, "SIG_IN", i2.id), ["SIG_IN_CH2", "SIG_IN"]);
  const netToBoard = M.resolve(p, defs, ch.id, {...wireTarget, instanceId: i2.id});
  assert.deepEqual([netToBoard.docId, netToBoard.net, netToBoard.ids], [boardA.id, "SIG_IN_CH2", ["pa-tr-2"]]);
  const netToSheet = M.resolve(p, defs, boardA.id, {kind: "net", net: "SIG_IN_CH3", docId: boardA.id});
  assert.deepEqual([netToSheet.docId, netToSheet.instanceId], [ch.id, i3.id]);
  assert.deepEqual(netToSheet.ids.slice().sort(), ["ch-nl-in", "ch-port-in", "ch-w-in"]);

  // Unlinked parts: channel parts expand to R2_CH1..3; root R1 stays distinct from channel R1_CH1..3.
  assert.deepEqual(M.resolve(p, defs, ch.id, {...M.targetAt(ch, defs, r2Sch, null), instanceId: i2.id}).ids, ["pa-r2-2"]);
  assert.deepEqual(M.resolve(p, defs, boardA.id, M.targetAt(boardA, defs, boardA.items.find(i => i.id === "pa-r2-3"), null)).ids, ["ch-r2"]);
  assert.deepEqual(M.mirror(p, defs, ch.id, ["ch-r2"], boardA.id).sort(), ["pa-r2-1", "pa-r2-2", "pa-r2-3"]);
  assert.deepEqual(M.mirror(p, defs, top.id, ["top-r1"], boardA.id), ["pa-root-r1"]);
  assert.deepEqual(M.mirror(p, defs, ch.id, ["ch-r1"], boardA.id).sort(), ["pa-r1-1", "pa-r1-2", "pa-r1-3"]);

  // Multi-board: part and net only on Board B resolve to Board B; mirror targets each board independently.
  const r9Hit = M.resolve(p, defs, top.id, M.targetAt(top, defs, top.items.find(i => i.id === "top-r-only-b"), null));
  assert.deepEqual([r9Hit.docId, r9Hit.ids], [boardB.id, ["pb-r9"]]);
  const auxHit = M.resolve(p, defs, top.id, M.targetAt(top, defs, top.items.find(i => i.id === "top-w-b"), null));
  assert.deepEqual([auxHit.docId, auxHit.ids, auxHit.net], [boardB.id, ["pb-tr-aux"], "AUX_B"]);
  assert.deepEqual(M.mirror(p, defs, ch.id, ["ch-r1"], boardB.id), ["pb-r1-2"]);
  assert.deepEqual(M.mirror(p, defs, ch.id, ["ch-pwr-gnd"], boardA.id), ["pa-tr-gnd"]);
  assert.deepEqual(M.mirror(p, defs, ch.id, ["ch-pwr-gnd"], boardB.id), ["pb-tr-gnd"]);
  // Preferred board shifts tie-break to Board B when both boards have R1_CH2.
  const prevPref = A.preferredDocument;
  A.preferredDocument = (_proj, kind) => kind === "pcb" ? boardB : null;
  try {
    assert.deepEqual(M.resolve(p, defs, ch.id, {...M.targetAt(ch, defs, r1Sch, null), instanceId: i2.id}).docId, boardB.id);
  } finally {
    A.preferredDocument = prevPref;
  }
}

// 2. Tie 3: multichannel port and schObjects / pcbDraw WaffleKernelHost.version() cache invalidation.
{
  assert.equal(M.baseLink("abc@inst1"), "abc");
  let customCalls = 0;
  Host.provide("multichannel", {baseLink: s => { customCalls++; return s.split("#")[0]; }});
  try {
    assert.equal(M.baseLink("xyz#ch2"), "xyz");
    assert.equal(customCalls, 1, "baseLink delegates to WaffleKernelHost multichannel port");
  } finally {
    Host.provide("multichannel", null);
  }

  require(appFile("undo-store.js"));
  const U = WaffleUndoStore, J = WaffleJournal;
  const p = A.project("CacheVersion", [resDef]);
  const sheet = p.documents[0], board = p.documents[1];
  const dim = {id: "d1", kind: "graphic", dimension: true, net: "N1", x: 0, y: 0};
  const sw = {id: "sw1", kind: "wire", points: [[0, 0], [4, 0]]};
  board.items.push(dim);
  sheet.items.push(sw, {id: "snl1", kind: "netlabel", text: "S1", x: 0, y: 0});
  const defs = defsOf(p);
  U.reset(p); U.mark(p);
  // Without pcbDraw provided, dimension falls back to [item.x, item.y] = [0, 0, 0, 0].
  assert.deepEqual(M.netObjectsBatch(board, defs, ["N1"], {project: p, cacheKey: 1}).get("N1").box, [0, 0, 0, 0]);
  // Providing pcbDraw bumps Host.version("pcbDraw") and invalidates rememberedNets even at the same cacheKey & journal version.
  Host.provide("pcbDraw", {dimensionPoints: () => [[10, 20], [30, 40]]});
  try {
    assert.deepEqual(M.netObjectsBatch(board, defs, ["N1"], {project: p, cacheKey: 1}).get("N1").box, [10, 20, 30, 40]);
    // Pure uncached when cacheKey is omitted or null: mutations without journal record are immediately visible.
    dim.x = 99;
    Host.provide("pcbDraw", {dimensionPoints: it => [[it.x, 0], [it.x + 1, 1]]});
    assert.deepEqual(M.netObjectsBatch(board, defs, ["N1"], {project: p, cacheKey: 1}).get("N1").box, [99, 0, 100, 1]);
    dim.x = 120;
    assert.deepEqual(M.netObjectsBatch(board, defs, ["N1"], {project: p, cacheKey: 1}).get("N1").box, [99, 0, 100, 1], "cacheKey keeps cached box for committed revision");
    assert.deepEqual(M.netObjectsBatch(board, defs, ["N1"], {project: p, cacheKey: null}).get("N1").box, [120, 0, 121, 1], "null cacheKey bypasses cache");
    assert.deepEqual(M.netObjectsBatch(board, defs, ["N1"], {project: p}).get("N1").box, [120, 0, 121, 1], "omitted cacheKey is uncached");
    // WaffleJournal.dragging suppresses rememberedNets even when a non-null cacheKey is passed.
    let draggingState = null;
    const dragHost = {project: () => p, doc: () => board, defs: () => defs, drag: () => draggingState, revision: () => 1};
    assert.deepEqual(M.netObjectsBatch(board, defs, ["N1"], {project: p, cacheKey: 1, revisionHost: dragHost}).get("N1").box, [99, 0, 100, 1], "non-dragging host hits committed cache");
    draggingState = {before: true};
    assert.equal(J.dragging(board, dragHost), true);
    assert.deepEqual(M.netObjectsBatch(board, defs, ["N1"], {project: p, cacheKey: 1, revisionHost: dragHost}).get("N1").box, [120, 0, 121, 1], "WaffleJournal.dragging bypasses rememberedNets");
    draggingState = null;

    // Array cacheKey passed directly to netObjects caches & invalidates, and Host.version("harness") invalidates cached schematic nets.
    assert.deepEqual(M.netObjects(sheet, defs, "S1", undefined, p, ["sch", 1]).box, [0, 0, 4, 0]);
    sw.points[1] = [8, 0];
    assert.deepEqual(M.netObjects(sheet, defs, "S1", undefined, p, ["sch", 1]).box, [0, 0, 4, 0], "array cacheKey directly in netObjects caches per key");
    assert.deepEqual(M.netObjects(sheet, defs, "S1", undefined, p, ["sch", 2]).box, [0, 0, 8, 0], "changed array cacheKey invalidates");
    sw.points[1] = [12, 0];
    assert.deepEqual(M.netObjects(sheet, defs, "S1", undefined, p, ["sch", 2]).box, [0, 0, 8, 0], "still cached before harness load");
    Host.provide("harness", {});
    assert.deepEqual(M.netObjects(sheet, defs, "S1", undefined, p, ["sch", 2]).box, [0, 0, 12, 0], "Host.version(\"harness\") invalidates cached schematic nets");
  } finally {
    Host.provide("harness", null);
    Host.provide("pcbDraw", null);
    U.reset();
  }
}

// 3. Design worker query-selection manifest loads kernel/model/counterparts.js and NEVER crossprobe.js or nav-common.js.
{
  require(appFile("design-worker-modules.js"));
  const loaded = [];
  WaffleDesignWorkerModules.handler("query-selection", {}, {
    load: (...files) => {
      for (const f of files) {
        loaded.push(f);
        if (f === "packages/query/design-query-worker-modules.js") require(appFile(f));
      }
    },
    documents: new Map(),
    cancelled: () => Error("cancelled")
  });
  assert.ok(loaded.includes("kernel/model/counterparts.js"), "query-selection loads kernel/model/counterparts.js");
  assert.ok(!loaded.includes("shell/navigation/crossprobe.js"), "query-selection must not load shell/navigation/crossprobe.js");
  assert.ok(!loaded.includes("shell/workbench/nav-common.js"), "query-selection must not load shell/workbench/nav-common.js");
}

// 4. API separation: WaffleCrossProbe does not re-export any moved WaffleCounterparts matching function.
{
  require(appFile("nav-common.js"));
  require(appFile("crossprobe.js"));
  const moved = ["targetAt", "targetForSelection", "resolve", "resolveLocal", "compiledNetMembers", "highlightScopeIn",
    "compiledHighlightScope", "compiledNetForHit", "baseLink", "terminal", "mirror", "netOf", "netsOf", "pinNet",
    "netObjects", "netObjectsBatch", "schematicNets", "netCandidates"];
  for (const name of moved) {
    assert.equal(typeof WaffleCounterparts[name], "function", "WaffleCounterparts exports " + name);
    assert.equal(Object.hasOwn(WaffleCrossProbe, name), false, "WaffleCrossProbe must not keep moved matching export " + name);
  }
}

console.log("PASS counterparts: standalone kernel, repeated channels, multi-board, unlinked parts, cacheKey/version invalidation, worker manifest and API split");
