"use strict";
// Oracle-parity and scaling regression tests for algorithmic complexity reductions in
// app/kernel/model/{signals,model,hierarchy,sch-semantics,board-edit}.js and
// app/kernel/records/project-rules.js.
const assert = require("node:assert/strict");
require("../../app/kernel/model/model.js");
require("../../app/kernel/model/layers.js");
require("../../app/kernel/model/hierarchy.js");
require("../../app/kernel/model/sch-semantics.js");
require("../../app/kernel/model/board-edit.js");
require("../../app/packages/pcb-stackup/stackup.js");
require("../../app/packages/drc/rules.js");
require("../../app/kernel/model/signals.js");
require("../../app/kernel/records/project-rules.js");

const A = Waffle, S = WaffleSignals, H = WaffleHierarchy, Sem = WaffleSchSemantics;
const BE = WaffleBoardEdit, PR = WaffleProjectRules, R = WaffleRules;
const nowMs = () => (typeof performance !== "undefined" && performance.now ? performance.now() : Date.now());
const sorted = it => [...it].sort();
const clone = v => JSON.parse(JSON.stringify(v));

// ---------------------------------------------------------------- 1. WaffleSignals: query accessors & reconcile
{
  // Oracle parity for netsOfSignal, netsOfTag, scopeEnv.inSignal, scopeEnv.pathTags (including buses, stages,
  // case-insensitivity, missing names, and Set mutation isolation).
  const b = {
    id: "b-sig", kind: "pcb", name: "Board", items: [
      {id: "u1", kind: "part", ref: "U1", def: "d", value: "", x: 0, y: 0, pinNets: {1: "D0_P", 2: "D0_N", 3: "D1_P", 4: "D1_N"}},
      {id: "c1", kind: "part", ref: "C1", def: "d", value: "", x: 0, y: 0, pinNets: {1: "D0_P", 2: "D0_P_C"}},
      {id: "c2", kind: "part", ref: "C2", def: "d", value: "", x: 0, y: 0, pinNets: {1: "D0_N", 2: "D0_N_C"}}
    ]
  };
  const p = {
    format: "atrium", version: 1, name: "SigOracle", library: [], documents: [b],
    signals: {
      version: 1,
      signals: [
        {id: "s0", name: "LANE0", kind: "diff", legs: [{polarity: 1, nets: ["D0_P"]}, {polarity: -1, nets: ["D0_N"]}], tags: ["HS"],
          paths: [{name: "XS_L0", from: {part: "u1", pin: "1"}, to: {part: "c1", pin: "2"}, nets: ["D0_P", "D0_P_C"], tags: ["PathTag"]}]},
        {id: "s1", name: "LANE1", kind: "diff", legs: [{polarity: 1, nets: ["D1_P"]}, {polarity: -1, nets: ["D1_N"]}], tags: ["HS"]},
        {id: "b0", name: "BUS_ALL", kind: "bus", members: ["s0", "s1"], tags: ["BusTag"]}
      ],
      tags: [{name: "HS"}, {name: "BusTag"}, {name: "PathTag"}, {name: "NetOnly"}],
      nets: {CLK: {tags: ["NetOnly"]}, D0_P: {tags: ["NetOnly"]}}
    }
  };
  const M = S.model(p, b), env = S.scopeEnv(b, p);
  // Naive reference oracles
  const refNetsOfSignal = name => {
    const low = String(name).toLowerCase();
    const s = M.signals.find(x => x.name.toLowerCase() === low);
    if (!s) {
      const st = M.stages().find(x => x.name.toLowerCase() === low);
      return new Set(st ? [st.positive, st.negative] : []);
    }
    const out = new Set(), walk = (x, seen = new Set()) => {
      if (seen.has(x.id)) return; seen.add(x.id);
      if (x.kind === "bus") x.members.forEach(m => M.byId.has(m) && walk(M.byId.get(m), seen));
      else for (const l of x.legs) for (const n of l.nets) out.add(n);
    };
    walk(s); return out;
  };
  const refNetsOfTag = tag => {
    const low = String(tag).toLowerCase(), out = new Set();
    for (const n of ["D0_P", "D0_N", "D0_P_C", "D0_N_C", "D1_P", "D1_N", "CLK", "NO_SUCH"]) {
      if (M.tagsOf(n).has(low)) out.add(n);
    }
    return out;
  };
  for (const name of ["LANE0", "lane0", "LANE0.1", "BUS_ALL", "bus_all", "MISSING"]) {
    const got = M.netsOfSignal(name), ref = refNetsOfSignal(name);
    assert.deepEqual(sorted(got), sorted(ref), "netsOfSignal parity for " + name);
    // Mutating returned Set must not poison internal cache.
    got.add("POISON");
    assert.deepEqual(sorted(M.netsOfSignal(name)), sorted(ref), "netsOfSignal cache isolation for " + name);
    for (const net of ["D0_P", "D0_P_C", "D1_N", "CLK", ""]) {
      assert.equal(env.inSignal(net, name), !!net && ref.has(net), "inSignal parity for " + net + " in " + name);
    }
  }
  for (const tag of ["HS", "hs", "BusTag", "NetOnly", "MISSING"]) {
    const got = M.netsOfTag(tag), ref = refNetsOfTag(tag);
    assert.deepEqual(sorted(got), sorted(ref), "netsOfTag parity for " + tag);
    got.add("POISON");
    assert.deepEqual(sorted(M.netsOfTag(tag)), sorted(ref), "netsOfTag cache isolation for " + tag);
  }
  assert.deepEqual(sorted(env.pathTags("xs_l0")), ["bustag", "hs", "pathtag"]);
  assert.deepEqual(sorted(env.pathTags("NO_SUCH_PATH")), []);
}

{
  // Multi-board reconcile parity + scaling for diffPairs, diffPairClasses, netClasses, xSignals.
  function makeSignalsProject(n) {
    const b1 = {id: "b1", kind: "pcb", name: "B1", items: []};
    const b2 = {id: "b2", kind: "pcb", name: "B2", items: []};
    const diffPairs = [], pairNames = [], netClassNets = [];
    for (let i = 0; i < n; i++) {
      const name = "DP_" + i, pos = "N" + i + "_P", neg = "N" + i + "_N";
      diffPairs.push({name, positive: pos, negative: neg});
      pairNames.push(name);
      netClassNets.push(pos, neg);
    }
    const p = {format: "atrium", version: 1, name: "SigScale", library: [], documents: [b1, b2]};
    S.applyClasses(p, b1, {
      diffPairs,
      diffPairClasses: {ALL_DP: pairNames},
      netClasses: {ALL_NETS: netClassNets}
    });
    return {p, b1, b2, diffPairs, pairNames, netClassNets};
  }
  // Multi-board edit: add second board's pairs & classes, modify b1's classes & xSignals, verify exact round-trip.
  const {p, b1, b2, diffPairs, pairNames} = makeSignalsProject(12);
  S.applyClasses(p, b2, {
    diffPairs,
    diffPairClasses: {ALL_DP: pairNames.slice(0, 6)},
    netClasses: {ALL_NETS: ["N0_P", "N0_N"], B2_ONLY: ["N1_P", "N1_N"]}
  });
  const xs = [{name: "XS_0", from: {ref: "U1", pin: "1"}, to: {ref: "U2", pin: "1"}, nets: ["N0_P"]}];
  S.applyClasses(p, b1, {
    diffPairs: diffPairs.slice(0, 10),
    diffPairClasses: {ALL_DP: pairNames.slice(0, 8), EXTRA: pairNames.slice(8, 10)},
    netClasses: {ALL_NETS: ["N0_P", "N0_N", "N2_P"]},
    xSignals: xs,
    xSignalClasses: {XGRP: ["XS_0"]}
  });
  const L1 = S.toLegacy(p, b1), L2 = S.toLegacy(p, b2);
  assert.equal(L1.diffPairs.length, 10);
  assert.equal(L2.diffPairs.length, 12, "b2 pairs untouched by b1 edit");
  assert.equal(L1.diffPairClasses.ALL_DP.length, 8);
  assert.equal(L1.diffPairClasses.EXTRA.length, 2);
  assert.equal(L2.diffPairClasses.ALL_DP.length, 6, "b2 pair class untouched by b1 split");
  assert.deepEqual(L1.netClasses.ALL_NETS, ["N0_N", "N0_P", "N2_P"]);
  assert.deepEqual(L2.netClasses.B2_ONLY, ["N1_N", "N1_P"]);
  assert.deepEqual(L1.xSignalClasses.XGRP, ["XS_0"]);
  S.validate(p.signals);

  // Multi-board shared-seed-net xSignal parity: splitting shared sigB on N2 must NOT clobber earlier sigA on N1.
  {
    const sb1 = {id: "b1", kind: "pcb", name: "B1", items: []};
    const sb2 = {id: "b2", kind: "pcb", name: "B2", items: []};
    const sp = {
      format: "atrium", version: 1, name: "SharedSeedXs", library: [], documents: [sb1, sb2],
      signals: {
        version: 1,
        signals: [
          {id: "sigA", name: "SigA", kind: "single", boards: ["b1"], legs: [{nets: ["N1"]}], span: false},
          {id: "sigB", name: "SigB", kind: "single", legs: [{nets: ["N1", "N2"]}], span: false}
        ],
        tags: [], nets: {}
      }
    };
    S.applyClasses(sp, sb1, {
      xSignals: [
        {name: "XS_1", from: {ref: "U1", pin: "2"}, to: {ref: "U2", pin: "2"}, nets: ["N2"]},
        {name: "XS_2", from: {ref: "U1", pin: "1"}, to: {ref: "U2", pin: "1"}, nets: ["N1"]}
      ],
      xSignalClasses: {}
    });
    const sigA = sp.signals.signals.find(s => s.id === "sigA");
    assert.deepEqual((sigA.paths || []).map(x => x.name), ["XS_2"], "XS_2 stays on earlier sigA after sigB splits");
    const sigBSplit = sp.signals.signals.find(s => s.id !== "sigA" && s.id !== "sigB");
    assert.deepEqual((sigBSplit.paths || []).map(x => x.name), ["XS_1"], "XS_1 attaches to split sigB copy");
    S.validate(sp.signals);
  }

  // Multi-board reconcile scaling: editing diffPairClasses across N shared diff pairs (and buses) triggers N isolateSignal splits.
  function benchMultiBoardReconcile(n) {
    const mb1 = {id: "mb1", kind: "pcb", name: "MB1", items: []};
    const mb2 = {id: "mb2", kind: "pcb", name: "MB2", items: []};
    const sigs = [], pairNames = [];
    for (let i = 0; i < n; i++) {
      const name = "DP_" + i;
      sigs.push({id: "s-" + i, name, kind: "diff", legs: [{polarity: 1, nets: ["P" + i]}, {polarity: -1, nets: ["N" + i]}], span: false});
      pairNames.push(name);
    }
    sigs.push({id: "bus-0", name: "ALL_BUS", kind: "bus", members: sigs.slice(0, Math.min(8, n)).map(s => s.id)});
    const mp = {format: "atrium", version: 1, name: "MultiScale", library: [], documents: [mb1, mb2], signals: {version: 1, signals: sigs, tags: [], nets: {}}};
    const t0 = nowMs();
    S.applyClasses(mp, mb1, {diffPairClasses: {GRP: pairNames}});
    const elapsed = nowMs() - t0;
    assert.equal(S.toLegacy(mp, mb1).diffPairClasses.GRP.length, n);
    assert.equal(S.toLegacy(mp, mb2).diffPairClasses.GRP, undefined);
    const bus = mp.signals.signals.find(s => s.id === "bus-0");
    assert.ok(bus.members.length >= Math.min(8, n) * 2, "shared bus tracks both original and split member IDs");
    return elapsed;
  }
  benchMultiBoardReconcile(80);
  const tMbSmall = benchMultiBoardReconcile(250), tMbLarge = benchMultiBoardReconcile(1000);
  assert.ok(tMbLarge < Math.max(tMbSmall * 8, 500), "multi-board reconcile isolateSignal scaling: N=250 " + tMbSmall.toFixed(1) + "ms vs N=1000 " + tMbLarge.toFixed(1) + "ms");

  // Scaling check: applyClasses updating diffPairClasses + netClasses on N vs 4N pairs,
  // plus scopeEnv.inSignal across 10*N queries.
  function benchSignals(n) {
    const b = {id: "b", kind: "pcb", name: "B", items: []};
    const p0 = {format: "atrium", version: 1, name: "Bench", library: [], documents: [b]};
    const pairs = [], names = [], nets = [];
    for (let i = 0; i < n; i++) {
      pairs.push({name: "P" + i, positive: "A" + i + "_P", negative: "A" + i + "_N"});
      names.push("P" + i);
      nets.push("A" + i + "_P", "A" + i + "_N");
    }
    S.applyClasses(p0, b, {diffPairs: pairs, diffPairClasses: {G0: names.slice(0, n >> 1)}, netClasses: {C0: nets.slice(0, n)}});
    const t0 = nowMs();
    S.applyClasses(p0, b, {diffPairs: pairs, diffPairClasses: {G0: names}, netClasses: {C0: nets}});
    const env = S.scopeEnv(b, p0);
    let hits = 0;
    for (let i = 0; i < n; i++) {
      if (env.inSignal("A" + i + "_P", "P" + i)) hits++;
      if (env.inSignal("A" + i + "_N", "P" + ((i + 1) % n))) hits++;
    }
    const elapsed = nowMs() - t0;
    assert.equal(hits, n);
    return elapsed;
  }
  benchSignals(60); // warm up JIT
  const tSmall = benchSignals(150), tLarge = benchSignals(600);
  // 4x N: O(N^2) would be ~16x; linear/log-linear stays well under 10x.
  assert.ok(tLarge < Math.max(tSmall * 10, 400), "signals reconcile + inSignal scaling: N=150 " + tSmall.toFixed(1) + "ms vs N=600 " + tLarge.toFixed(1) + "ms");
}

// ---------------------------------------------------------------- 2. joinSegments & busNetworks
{
  // Naive O(W * P) reference oracle for joinSegments.
  function naiveJoinSegments(coords, items, tol, join, margin = 0) {
    const rows = new Map(), cols = new Map();
    const push = (m, k, v) => { let l = m.get(k); if (!l) m.set(k, l = []); l.push(v); };
    for (const [k, p] of coords) { push(rows, Math.round(p[1] * 1e4), [k, p]); push(cols, Math.round(p[0] * 1e4), [k, p]); }
    for (const [w, k] of items) for (let n = 1; n < w.points.length; n++) {
      const a = w.points[n - 1], b = w.points[n];
      if (a[1] === b[1] || a[0] === b[0]) {
        const axis = a[1] === b[1] ? rows : cols, at = Math.round((a[1] === b[1] ? a[1] : a[0]) * 1e4);
        for (let d = -margin; d <= margin; d++) for (const [j, p] of axis.get(at + d) || []) if (A.nearSegment(p, a, b) < tol) join(k, j);
      } else for (const [j, p] of coords) if (A.nearSegment(p, a, b) < tol) join(k, j);
    }
  }
  // Build dense collinear horizontal/vertical points (>16 per row/col) + diagonal segments (short & long) + near-tol misses.
  const coords = new Map(), items = [];
  for (let i = 0; i < 80; i++) {
    coords.set("h" + i, [i * 2.54, 10]);
    coords.set("v" + i, [20, i * 2.54]);
    coords.set("d" + i, [i * 1.5, i * 1.5]);
  }
  // Boundary points near tolerance on horizontal row
  coords.set("near-in", [5, 10 + 0.00005]);
  coords.set("near-out", [5, 10 + 0.0005]);
  coords.set("dup", [2.54, 10]);
  items.push(
    [{points: [[0, 10], [25.4, 10]]}, "wH1"],
    [{points: [[50.8, 10], [200, 10]]}, "wH2"],
    [{points: [[20, 0], [20, 50.8]]}, "wV1"],
    [{points: [[0, 0], [15, 15]]}, "wDshort"],
    [{points: [[0, 0], [118.5, 118.5]]}, "wDlong"],
    [{points: [[5, 5], [5, 5]]}, "wZero"] // degenerate zero-length segment
  );
  for (const margin of [0, 2]) {
    const got = new Set(), ref = new Set();
    Sem.joinSegments(coords, items, 0.00011, (a, b) => got.add(a + "|" + b), margin);
    naiveJoinSegments(coords, items, 0.00011, (a, b) => ref.add(a + "|" + b), margin);
    assert.deepEqual(sorted(got), sorted(ref), "joinSegments parity (margin=" + margin + ")");
  }
  // Hierarchy.joinSegments parity
  const hGot = new Set(), hRef = new Set();
  H.joinSegments(coords, items, 0.00011, (a, b) => hGot.add(a + "|" + b));
  naiveJoinSegments(coords, items, 0.00011, (a, b) => hRef.add(a + "|" + b), 0);
  assert.deepEqual(sorted(hGot), sorted(hRef), "WaffleHierarchy.joinSegments parity");

  // Scaling check for joinSegments: N collinear segments on one row + N diagonal segments.
  function benchJoin(n) {
    const c = new Map(), ws = [];
    for (let i = 0; i < n; i++) {
      c.set("p" + i, [i * 2, 0]);
      ws.push([{points: [[i * 2, 0], [i * 2 + 1.5, 0]]}, "wh" + i]);
      c.set("q" + i, [i * 3, i * 2 + 10]);
      ws.push([{points: [[i * 3, i * 2 + 10], [i * 3 + 1.5, i * 2 + 11]]}, "wd" + i]);
    }
    let count = 0;
    const t0 = nowMs();
    Sem.joinSegments(c, ws, 0.00011, () => { count++; }, 2);
    const elapsed = nowMs() - t0;
    assert.equal(count, 2 * n);
    return elapsed;
  }
  benchJoin(200);
  const tj1 = benchJoin(500), tj4 = benchJoin(2000);
  assert.ok(tj4 < Math.max(tj1 * 10, 200), "joinSegments scaling: N=500 " + tj1.toFixed(1) + "ms vs N=2000 " + tj4.toFixed(1) + "ms");
}

{
  // Oracle parity for WaffleSchSemantics.busNetworks including X-crossings, T-junctions, diagonals, includeUnnamed.
  function naiveBusNetworks(doc, {includeUnnamed = false} = {}) {
    const buses = doc.items.filter(i => i.kind === "bus" && i.points?.length > 1);
    if (!buses.length) return [];
    const sets = WaffleGeometry.unionFind(buses.length), root = n => sets.find(n);
    const on = (p, b) => b.points.some((q, n) => n && A.nearSegment(p, b.points[n - 1], q) < 1e-4);
    buses.forEach((b, x) => buses.forEach((c, y) => { if (y > x && (b.points.some(p => on(p, c)) || c.points.some(p => on(p, b)))) sets.union(x, y); }));
    const nets = new Map();
    const place = (p, name) => { const n = buses.findIndex(b => on(p, b)); if (n < 0) return; const r = root(n); if (!nets.has(r)) nets.set(r, {names: [], buses: buses.filter((_, k) => root(k) === r)}); nets.get(r).names.push(name); };
    for (const i of doc.items) {
      if (i.kind === "sheetsymbol") { for (const e of i.entries || []) if (Sem.isBus(e.name)) place(Sem.entryPoint(i, e), {name: e.name, item: i, entry: e}); }
      else if (["netlabel", "port", "offsheet", "power"].includes(i.kind) && Sem.isBus(i.text)) place([i.x, i.y], {name: i.text.trim(), item: i});
    }
    if (includeUnnamed) for (let n = 0; n < buses.length; n++) {
      const r = root(n);
      if (!nets.has(r)) nets.set(r, {names: [], buses: buses.filter((_, k) => root(k) === r)});
    }
    return [...nets.values()];
  }
  const doc = {
    id: "s1", kind: "schematic", name: "S1", items: [
      // X-crossing of two unconnected buses: bus0 horizontal, bus1 vertical
      {id: "bus0", kind: "bus", points: [[0, 0], [10, 0]]},
      {id: "bus1", kind: "bus", points: [[5, -5], [5, 5]]},
      // Label right on X-crossing must deterministically pick bus0 (lowest index)
      {id: "lblCross", kind: "netlabel", x: 5, y: 0, text: "D[0..7]"},
      // T-junction chain + diagonal bus
      {id: "bus2", kind: "bus", points: [[20, 0], [30, 0]]},
      {id: "bus3", kind: "bus", points: [[25, 0], [25, 10]]},
      {id: "bus4", kind: "bus", points: [[25, 10], [35, 20]]},
      {id: "lblChain", kind: "port", x: 35, y: 20, text: "A[0..15]"},
      // Isolated unnamed bus
      {id: "bus5", kind: "bus", points: [[100, 100], [110, 100]]},
      // Sheet symbol entry on bus2
      {id: "sym1", kind: "sheetsymbol", x: 20, y: 0, w: 10, h: 10, entries: [{id: "e1", side: "left", offset: 0, name: "A[0..15]"}]}
    ]
  };
  const norm = list => list.map(g => ({names: g.names.map(x => x.name + ":" + x.item.id), buses: g.buses.map(b => b.id)}));
  for (const includeUnnamed of [false, true]) {
    assert.deepEqual(norm(Sem.busNetworks(doc, {includeUnnamed})), norm(naiveBusNetworks(doc, {includeUnnamed})), "busNetworks parity (includeUnnamed=" + includeUnnamed + ")");
  }
  assert.deepEqual(Sem.busNetworks({id: "e", kind: "schematic", items: []}), [], "empty sheet");

  function benchBus(n) {
    const items = [];
    for (let i = 0; i < n; i++) {
      const y = i * 5;
      items.push({id: "b" + i + "a", kind: "bus", points: [[0, y], [10, y]]});
      items.push({id: "b" + i + "b", kind: "bus", points: [[10, y], [20, y]]});
      items.push({id: "l" + i, kind: "netlabel", x: 5, y, text: "D" + i + "[0..3]"});
    }
    const t0 = nowMs();
    const res = Sem.busNetworks({id: "s", kind: "schematic", items}, {includeUnnamed: true});
    const elapsed = nowMs() - t0;
    assert.equal(res.length, n);
    return elapsed;
  }
  benchBus(100);
  const tb1 = benchBus(300), tb4 = benchBus(1200);
  assert.ok(tb4 < Math.max(tb1 * 10, 250), "busNetworks scaling: N=300 " + tb1.toFixed(1) + "ms vs N=1200 " + tb4.toFixed(1) + "ms");
}

// ---------------------------------------------------------------- 3. WaffleBoardEdit: closure, mirrors, transformPlan
{
  // Oracle parity for mates() (closure) across multi-hop alternating groupId / unionId chains + legacy union groupId.
  function naiveClosure(doc, seeds) {
    const groups = new Set(), unions = new Set(), ids = new Set(seeds.map(i => i.id));
    const note = i => {
      let grew = false;
      if (i.groupId != null && !groups.has(i.groupId)) { groups.add(i.groupId); grew = true; }
      const u = BE.unionOf(i);
      if (u && !unions.has(u)) { unions.add(u); grew = true; }
      return grew;
    };
    for (const i of seeds) note(i);
    let out = seeds, grew = true;
    while (grew) {
      grew = false;
      out = doc.items.filter(i => ids.has(i.id) || i.groupId != null && groups.has(i.groupId) || unions.has(BE.unionOf(i)));
      for (const i of out) if (note(i)) grew = true;
    }
    return out;
  }
  const items = [];
  // Chain of 40 alternating groups and unions
  for (let i = 0; i < 40; i++) {
    items.push({id: "c" + i, kind: "via", x: i, y: 0, diameter: 0.5, drill: 0.2, groupId: "g" + i, unionId: "u" + i});
    items.push({id: "b" + i, kind: "via", x: i, y: 1, diameter: 0.5, drill: 0.2, groupId: "g" + (i + 1), unionId: "u" + i});
  }
  // Legacy union stored in groupId + unrelated items
  items.push({id: "leg1", kind: "via", x: 0, y: 5, diameter: 0.5, drill: 0.2, groupId: "union:legacy1"});
  items.push({id: "leg2", kind: "via", x: 1, y: 5, diameter: 0.5, drill: 0.2, groupId: "union:legacy1"});
  items.push({id: "solo", kind: "via", x: 9, y: 9, diameter: 0.5, drill: 0.2});
  const doc = {id: "b", kind: "pcb", name: "B", items};
  for (const seeds of [[items[0]], [{id: "c0"}], [items[items.length - 3]], [items[items.length - 1]], []]) {
    assert.deepEqual(BE.mates(doc, seeds).map(i => i.id), naiveClosure(doc, seeds).map(i => i.id), "closure parity");
  }

  // Scaling check for closure: chain of K linked groups/unions on N items.
  function benchClosure(n) {
    const arr = [];
    for (let i = 0; i < n; i++) {
      arr.push({id: "x" + i, kind: "via", x: i, y: 0, diameter: 0.5, drill: 0.2, groupId: "g" + i, unionId: "u" + i});
      arr.push({id: "y" + i, kind: "via", x: i, y: 1, diameter: 0.5, drill: 0.2, groupId: "g" + (i + 1), unionId: "u" + i});
    }
    const d = {id: "b", kind: "pcb", name: "B", items: arr};
    const t0 = nowMs();
    const res = BE.mates(d, [arr[0]]);
    const elapsed = nowMs() - t0;
    assert.equal(res.length, 2 * n);
    return elapsed;
  }
  benchClosure(100);
  const tc1 = benchClosure(400), tc4 = benchClosure(1600);
  assert.ok(tc4 < Math.max(tc1 * 10, 200), "closure scaling: N=400 " + tc1.toFixed(1) + "ms vs N=1600 " + tc4.toFixed(1) + "ms");

  // Parity + scaling for refreshMirrors / mirrorsStale / applyTransform / transformPlan(riders).
  function makeMirrorProject(n) {
    const lib = [], parts = [], riders = [];
    for (let i = 0; i < n; i++) {
      const def = {
        id: "def-" + i, name: "R" + i,
        footprint: {name: "FP" + i, pads: [{number: "1", x: -0.5, y: 0, w: 0.6, h: 0.6, drill: 0, layer: "Top", shape: "rect"}], shapes: []}
      };
      lib.push(def);
      parts.push({id: "p-" + i, kind: "part", def: def.id, ref: "R" + i, value: "10k", x: i * 2, y: 0, angle: 0, layer: "Top", pinNets: {}});
      riders.push({id: "t-" + i, kind: "track", layer: "Top", width: 0.2, points: [[i * 2, 0], [i * 2 + 1, 0]]});
    }
    const b = {id: "pcb1", kind: "pcb", name: "PCB", grid: 0.25, items: [...parts, ...riders], outline: []};
    const p = {format: "atrium", version: 1, name: "MirrorScale", library: lib, documents: [b]};
    return {p, b, parts, riders};
  }
  const mp = makeMirrorProject(20);
  const plan = BE.transformPlan(mp.b, new Map(mp.p.library.map(d => [d.id, d])), mp.parts.map(x => x.id), {mirror: true, riders: mp.riders.map(x => x.id)});
  assert.equal(plan.steps.length, 20);
  assert.equal(plan.riders.length, 20);
  BE.applyTransform(mp.b, mp.p, plan);
  assert.equal(BE.mirrorsStale(mp.p), false, "fresh mirrors are not stale");
  mp.p.library[0].footprint.pads[0].w = 0.8;
  assert.equal(BE.mirrorsStale(mp.p), true, "edited original makes mirrors stale");
  const refreshed = BE.refreshMirrors(mp.p);
  assert.equal(refreshed.length, 1);
  assert.equal(BE.mirrorsStale(mp.p), false, "refreshMirrors clears staleness");

  // Duplicate-id mirror entry preceding original in project.library: mirrorsStale and refreshMirrors must agree.
  {
    const orig = {
      id: "dup-def", name: "R_DUP",
      footprint: {name: "FP_DUP", pads: [{number: "1", x: -0.5, y: 0, w: 0.6, h: 0.6, drill: 0, layer: "Top", shape: "rect"}], shapes: []}
    };
    const staleMirror = {...A.pcbMirror.mirrored(clone(orig), 0), id: "dup-def", mirrorSig: "stale"};
    orig.footprint.pads[0].w = 0.9;
    const dupProj = {format: "atrium", version: 1, name: "DupMirror", library: [staleMirror, orig], documents: []};
    assert.equal(BE.mirrorsStale(dupProj), true, "mirrorsStale sees original behind duplicate-id mirror");
    assert.equal(BE.refreshMirrors(dupProj).length, 1, "refreshMirrors agrees with mirrorsStale on duplicate-id original");
    assert.equal(BE.mirrorsStale(dupProj), false, "refreshMirrors clears staleness for duplicate-id original");
  }

  function benchMirrors(n) {
    const m = makeMirrorProject(n);
    const defs = new Map(m.p.library.map(d => [d.id, d]));
    const t0 = nowMs();
    const pl = BE.transformPlan(m.b, defs, m.parts.map(x => x.id), {mirror: true, riders: m.riders.map(x => x.id)});
    BE.applyTransform(m.b, m.p, pl, defs);
    assert.equal(BE.mirrorsStale(m.p), false);
    assert.equal(BE.refreshMirrors(m.p).length, 0);
    return nowMs() - t0;
  }
  benchMirrors(50);
  const tm1 = benchMirrors(150), tm4 = benchMirrors(600);
  assert.ok(tm4 < Math.max(tm1 * 10, 400), "board-edit mirrors + transform scaling: N=150 " + tm1.toFixed(1) + "ms vs N=600 " + tm4.toFixed(1) + "ms");
}

// ---------------------------------------------------------------- 4. WaffleProjectRules: setBoard / validate scaling & parity
{
  function makeMultiBoardRules(n) {
    const p = A.project("RuleScale");
    const b1 = p.documents.find(d => d.kind === "pcb");
    const b2 = {...clone(b1), id: "board-2", name: "Board 2", items: []};
    p.documents.push(b2);
    const base = R.migrate(R.defaults());
    const tmpl = base.list.find(r => r.type === "clearance");
    const list1 = [...base.list];
    const list2 = [...base.list];
    for (let i = 0; i < n; i++) {
      list1.push({...clone(tmpl), id: "r1-" + i, name: "Clr_" + i, priority: i + 2, gap: 0.2 + (i % 5) * 0.01});
      list2.push({...clone(tmpl), id: "r2-" + i, name: "Clr_" + i, priority: i + 2, gap: 0.3 + (i % 5) * 0.01});
    }
    return {p, b1, b2, set1: {...base, list: list1}, set2: {...base, list: list2}};
  }
  // Parity test: collision numbering and priority split when two boards import colliding rule names and orders.
  const mr = makeMultiBoardRules(10);
  PR.edit(mr.p, bk => PR.setBoard(bk, mr.p, mr.b1, mr.set1, new Map(), {alone: true, migrated: true}));
  PR.edit(mr.p, bk => PR.setBoard(bk, mr.p, mr.b2, mr.set2, new Map(), {alone: true, migrated: true}));
  const v1 = PR.forBoard(mr.p, mr.b1), v2 = PR.forBoard(mr.p, mr.b2);
  assert.equal(v1.list.filter(r => r.type === "clearance").length, 11);
  assert.equal(v2.list.filter(r => r.type === "clearance").length, 11);
  PR.validate(mr.p.rules);

  // Conflicting shared rule reorder triggers split path in arrange() cleanly.
  const sp = A.project("SplitOrder"), sb1 = sp.documents.find(d => d.kind === "pcb");
  const sb2 = {...clone(sb1), id: "sb2", name: "SB2", items: []};
  sp.documents.push(sb2);
  PR.edit(sp, bk => {
    const t = bk.list.find(r => r.type === "clearance");
    bk.list.push({...clone(t), id: "sh1", name: "SharedA", priority: 2, gap: 0.25}, {...clone(t), id: "sh2", name: "SharedB", priority: 3, gap: 0.35});
  });
  // Put a board-2-only rule between SharedA and SharedB on sb2, then swap SharedA/SharedB on sb1.
  PR.edit(sp, bk => {
    const t = bk.list.find(r => r.type === "clearance");
    bk.list.push({...clone(t), id: "only2", name: "Only2", priority: 2, boards: [sb2.id], gap: 0.4});
  });
  const s1 = clone(PR.forBoard(sp, sb1));
  const clrs = s1.list.filter(r => r.type === "clearance");
  const sa = clrs.find(r => r.name === "SharedA"), sb = clrs.find(r => r.name === "SharedB");
  sa.priority = 99; sb.priority = 1;
  s1.list = [...s1.list.filter(r => r.type !== "clearance"), sb, ...clrs.filter(r => r !== sa && r !== sb), sa];
  PR.edit(sp, bk => PR.setBoard(bk, sp, sb1, s1));
  const after1 = PR.forBoard(sp, sb1).list.filter(r => r.type === "clearance").map(r => r.name);
  assert.ok(after1.indexOf("SharedB") < after1.indexOf("SharedA"), "sb1 sees swapped priority order");
  PR.validate(sp.rules);

  // Malformed/future ruleSets in validate(): lenient=true succeeds cleanly; lenient=false invokes invalid callback (never uncaught TypeError).
  {
    const baseBook = clone(PR.book(A.project("BadRuleSets")));
    for (const badKeys of [{keys: {ruleSets: [{}]}}, {keys: {ruleSets: "bad"}}, {boardKeys: {b1: {ruleSets: [{}]}}}, {keys: {ruleSets: [{name: "OK"}]}, boardKeys: {b1: {ruleSets: "bad"}}}]) {
      const book = {...clone(baseBook), ...badKeys};
      assert.doesNotThrow(() => PR.validate(book, undefined, true), "lenient validate accepts malformed/future ruleSets");
      let reported = null;
      assert.throws(() => PR.validate(book, msg => { reported = msg; }, false));
      assert.equal(typeof reported, "string", "strict validate invokes invalid callback instead of uncaught TypeError");
    }
  }

  // Scaling check for multi-board setBoard + validate.
  function benchRules(n) {
    const m = makeMultiBoardRules(n);
    const t0 = nowMs();
    PR.edit(m.p, bk => PR.setBoard(bk, m.p, m.b1, m.set1, new Map(), {alone: true, migrated: true}));
    PR.edit(m.p, bk => PR.setBoard(bk, m.p, m.b2, m.set2, new Map(), {alone: true, migrated: true}));
    return nowMs() - t0;
  }
  benchRules(25);
  const tr1 = benchRules(80), tr4 = benchRules(320);
  assert.ok(tr4 < Math.max(tr1 * 10, 500), "project-rules setBoard+validate scaling: N=80 " + tr1.toFixed(1) + "ms vs N=320 " + tr4.toFixed(1) + "ms");
}

console.log("kernel-model-scaling ok");
