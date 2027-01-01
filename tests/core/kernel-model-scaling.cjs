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
require("../../app/kernel/model/net-ties.js");
require("../../app/kernel/format2/source-file.js");
require("../../app/kernel/records/project-rules.js");
require("../../app/kernel/records/table-data.js");
require("../../app/kernel/records/note-fields.js");

const A = Waffle, S = WaffleSignals, H = WaffleHierarchy, Sem = WaffleSchSemantics;
const BE = WaffleBoardEdit, PR = WaffleProjectRules, R = WaffleRules;
const NT = WaffleNetTies, TD = WaffleTableData, NF = WaffleNoteFields;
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

// ---------------------------------------------------------------- 5. Round 2 regressions & remaining scaling proofs
{
  // 5a. joinSegments NaN poisoning regression: a point with NaN in the sorted axis must not break bucket sort/binary search.
  const coords = new Map();
  for (let i = 0; i < 40; i++) coords.set("h" + i, [i * 2.54, 10]);
  coords.set("nanX", [NaN, 10]);
  coords.set("infX", [Infinity, 10]);
  for (let i = 0; i < 40; i++) coords.set("v" + i, [20, i * 2.54]);
  coords.set("nanY", [20, NaN]);
  coords.set("nanBoth", [NaN, NaN]);
  const items = [
    [{points: [[0, 10], [100, 10]]}, "wH"],
    [{points: [[20, 0], [20, 100]]}, "wV"],
    [{points: [[0, 0], [50, 50]]}, "wD"]
  ];
  const got = new Set(), ref = new Set();
  Sem.joinSegments(coords, items, 0.00011, (a, b) => got.add(a + "|" + b), 2);
  for (const [w, k] of items) for (let n = 1; n < w.points.length; n++) {
    const a = w.points[n - 1], b = w.points[n];
    for (const [j, p] of coords) if (A.nearSegment(p, a, b) < 0.00011) ref.add(k + "|" + j);
  }
  assert.deepEqual(sorted(got), sorted(ref), "joinSegments parity with NaN/Infinity coords in >16 buckets");

  // 5b. board-edit transformPlan stack-safety regression: mirroring >130k vertices must not throw RangeError.
  const bigPts = [];
  for (let i = 0; i < 140000; i++) bigPts.push([i * 0.01, (i % 7) * 0.1]);
  const bigDoc = {id: "b-big", kind: "pcb", name: "Big", grid: 0.25, outline: [], items: [{id: "poly1", kind: "polygon", layer: "Top", points: bigPts}]};
  const bigPlan = BE.transformPlan(bigDoc, new Map(), ["poly1"], {mirror: true, turn: 0});
  assert.equal(bigPlan.steps.length, 1);
  const mapped0 = bigPlan.steps[0].T.at([0, 0]);
  assert.ok(Math.abs(mapped0[0] - (139999 * 0.01)) < 1e-4, "transformPlan computes exact mirror midpoint on 140k-vertex item");

  // 5c. project-rules ordered() iterative DFS stack-safety + multi-type split regression.
  {
    const p = A.project("DeepOrder");
    const b1 = p.documents.find(d => d.kind === "pcb");
    const b2 = {...clone(b1), id: "deep-b2", name: "DeepB2", items: []};
    p.documents.push(b2);
    const base = R.migrate(R.defaults());
    const clrTmpl = base.list.find(r => r.type === "clearance");
    const half = 4800, deepCount = half * 2;
    const extra = [];
    for (let i = 0; i < half; i++) extra.push({...clone(clrTmpl), id: "dc-s-" + i, name: "DeepClrS_" + i, priority: i + 2, gap: 0.2});
    for (let i = 0; i < half; i++) extra.push({...clone(clrTmpl), id: "dc-b-" + i, name: "DeepClrB_" + i, priority: half + i + 2, boards: [b1.id], gap: 0.2});
    PR.edit(p, bk => { bk.list.push(...extra); });
    const s1 = clone(PR.forBoard(p, b1));
    // Reversing priority order on b1 forces ordered() to walk the full 9,600-node precedence chain (recursive DFS overflows stack).
    const clrs = s1.list.filter(r => r.type === "clearance").reverse();
    clrs.forEach((r, i) => { r.priority = i + 1; });
    s1.list = [...s1.list.filter(r => r.type !== "clearance"), ...clrs];
    PR.edit(p, bk => PR.setBoard(bk, p, b1, s1, new Map(), {migrated: true}));
    const after = PR.forBoard(p, b1).list.filter(r => r.type === "clearance");
    assert.equal(after.length, deepCount + 1);
    assert.equal(after[0].name, "DeepClrB_" + (half - 1));

    // Multi-type simultaneous split regression (clearance + width both conflict across boards)
    const mp = A.project("MultiTypeSplit"), mb1 = mp.documents.find(d => d.kind === "pcb"), mb2 = {...clone(mb1), id: "mb2", name: "MB2", items: []};
    mp.documents.push(mb2);
    PR.edit(mp, bk => {
      const ct = bk.list.find(r => r.type === "clearance"), wt = bk.list.find(r => r.type === "width");
      bk.list.push(
        {...clone(ct), id: "cA", name: "CA", priority: 2, gap: 0.2}, {...clone(ct), id: "cB", name: "CB", priority: 3, gap: 0.3},
        {...clone(ct), id: "c2", name: "C2", priority: 2, boards: [mb2.id], gap: 0.4},
        {...clone(wt), id: "wA", name: "WA", priority: 2, min: 0.15, preferred: 0.2, max: 0.5},
        {...clone(wt), id: "wB", name: "WB", priority: 3, min: 0.2, preferred: 0.25, max: 0.6},
        {...clone(wt), id: "w2", name: "W2", priority: 2, boards: [mb2.id], min: 0.25, preferred: 0.3, max: 0.7}
      );
    });
    const ms1 = clone(PR.forBoard(mp, mb1));
    const swapOrder = (type, n1, n2) => {
      const sub = ms1.list.filter(r => r.type === type), a = sub.find(r => r.name === n1), b = sub.find(r => r.name === n2);
      a.priority = 99; b.priority = 1;
      ms1.list = [...ms1.list.filter(r => r.type !== type), b, ...sub.filter(r => r !== a && r !== b), a];
    };
    swapOrder("clearance", "CA", "CB");
    swapOrder("width", "WA", "WB");
    PR.edit(mp, bk => PR.setBoard(bk, mp, mb1, ms1));
    const cNames = PR.forBoard(mp, mb1).list.filter(r => r.type === "clearance").map(r => r.name);
    const wNames = PR.forBoard(mp, mb1).list.filter(r => r.type === "width").map(r => r.name);
    assert.ok(cNames.indexOf("CB") < cNames.indexOf("CA"), "clearance split order preserved");
    assert.ok(wNames.indexOf("WB") < wNames.indexOf("WA"), "width split order preserved");
    PR.validate(mp.rules);
  }

  // 5d. signals.js many-class reconcile scaling + multi-board tag cleanup / bus-carried usedElsewhere parity.
  {
    const b1 = {id: "b1", kind: "pcb", name: "B1", items: []};
    const b2 = {id: "b2", kind: "pcb", name: "B2", items: []};
    const p = {
      format: "atrium", version: 1, name: "MultiRoleTag", library: [], documents: [b1, b2],
      signals: {
        version: 1,
        signals: [
          {id: "dp1", name: "DP1", kind: "diff", legs: [{polarity: 1, nets: ["P1"]}, {polarity: -1, nets: ["N1"]}], tags: ["SHARED_PC", "B1_ONLY_PC"], span: false},
          {id: "dp2", name: "DP2", kind: "diff", legs: [{polarity: 1, nets: ["P2"]}, {polarity: -1, nets: ["N2"]}], boards: ["b1"], tags: ["B1_ONLY_PC"], span: false},
          {id: "bus1", name: "BUS1", kind: "bus", boards: ["b2"], members: ["dp1"], tags: ["BUS_PC"]}
        ],
        tags: [
          {name: "SHARED_PC", as: {net: null, pair: "SHARED_PC", xsignal: null}},
          {name: "B1_ONLY_PC", as: {net: null, pair: "B1_ONLY_PC", xsignal: null}},
          {name: "BUS_PC", as: {net: null, pair: "BUS_PC", xsignal: null}},
          {name: "NC_BOTH", as: {net: "NC_BOTH", pair: null, xsignal: null}},
          {name: "NC_DROP", as: {net: "NC_DROP", pair: null, xsignal: null}}
        ],
        nets: {
          NET_A: {tags: ["NC_BOTH"]},
          NET_B: {tags: ["NC_DROP"], boards: ["b1"]}
        }
      }
    };
    // Drop DP2, remove B1_ONLY_PC, BUS_PC, NC_DROP, NC_BOTH on b1; b2 must retain SHARED_PC, BUS_PC, NC_BOTH.
    S.applyClasses(p, b1, {
      diffPairs: [{name: "DP1", positive: "P1", negative: "N1"}],
      diffPairClasses: {SHARED_PC: ["DP1"]},
      netClasses: {}
    });
    const L1 = S.toLegacy(p, b1), L2 = S.toLegacy(p, b2);
    assert.deepEqual(L1.diffPairClasses, {SHARED_PC: ["DP1"]});
    assert.equal(L1.netClasses.NC_DROP, undefined);
    assert.equal(L1.netClasses.NC_BOTH, undefined);
    assert.deepEqual(L2.diffPairClasses.BUS_PC, ["DP1"], "b2 bus-carried pair class preserved");
    assert.deepEqual(L2.diffPairClasses.SHARED_PC, ["DP1"]);
    assert.deepEqual(L2.netClasses.NC_BOTH, ["NET_A"], "b2 net class preserved");
    assert.ok(!p.signals.tags.some(t => t.name === "NC_DROP"), "unused net class tag dropped");
    assert.ok(p.signals.tags.some(t => t.name === "BUS_PC"), "bus-used tag on b2 kept");
    S.validate(p.signals);

    // Scaling proof: updating/deleting C distinct netClasses & diffPairClasses on 2 boards (O(C*(N+S+T)) -> O(C+N+S+T)).
    function benchManyClasses(c) {
      const mb1 = {id: "mb1", kind: "pcb", name: "MB1", items: []};
      const mb2 = {id: "mb2", kind: "pcb", name: "MB2", items: []};
      const diffPairs = [], diffPairClasses = {}, netClasses = {}, nextDpc = {}, nextNc = {};
      for (let i = 0; i < c; i++) {
        diffPairs.push({name: "DP" + i, positive: "P" + i, negative: "N" + i});
        diffPairClasses["PC" + i] = ["DP" + i];
        netClasses["NC" + i] = ["P" + i, "N" + i];
        if (i % 2 === 0) { nextDpc["PC" + i] = ["DP" + i]; nextNc["NC" + i] = ["P" + i]; }
      }
      const mp = {format: "atrium", version: 1, name: "ManyClasses", library: [], documents: [mb1, mb2]};
      S.applyClasses(mp, mb1, {diffPairs, diffPairClasses, netClasses});
      S.applyClasses(mp, mb2, {diffPairs, diffPairClasses, netClasses});
      const t0 = nowMs();
      S.applyClasses(mp, mb1, {diffPairs, diffPairClasses: nextDpc, netClasses: nextNc});
      const elapsed = nowMs() - t0;
      assert.equal(Object.keys(S.toLegacy(mp, mb1).netClasses).length, Math.ceil(c / 2));
      assert.equal(Object.keys(S.toLegacy(mp, mb2).netClasses).length, c);
      return elapsed;
    }
    benchManyClasses(40);
    const tmc1 = benchManyClasses(150), tmc4 = benchManyClasses(600);
    assert.ok(tmc4 < Math.max(tmc1 * 10, 400), "signals many-class reconcile scaling: C=150 " + tmc1.toFixed(1) + "ms vs C=600 " + tmc4.toFixed(1) + "ms");
  }

  // 5e. net-ties.js ERC oracle parity + scaling (O(T*N) -> O(N+T)).
  {
    const tieDef = NT.starter();
    const defs = new Map([[tieDef.id, tieDef]]);
    function runNetTieErc(numTies, numNets) {
      const items = [], nets = [], byPin = new Map();
      for (let i = 0; i < numTies; i++) {
        const id = "nt-" + i;
        items.push({id, kind: "part", def: tieDef.id, ref: "NT" + i, x: i * 10, y: 0, angle: 0});
        const a = "NET_A_" + i, b = i === 0 ? a : "NET_B_" + i;
        byPin.set(id + "/1", a);
        byPin.set(id + "/2", b);
      }
      // One externally shorted multi-name net connecting NT1's two nets
      nets.push({name: "NET_A_1", names: new Set(["NET_A_1", "NET_B_1"]), sources: [{name: "NET_A_1", item: items[1]}, {name: "NET_B_1", item: items[1]}]});
      for (let i = 0; i < numNets; i++) {
        const n = "EXTRA_" + i;
        nets.push({name: n, names: new Set([n]), sources: []});
      }
      const doc = {id: "sch1", kind: "schematic", name: "Sch1", items};
      const reports = [];
      const t0 = nowMs();
      NT.erc({defs, graphs: [{doc, nets, byPin}], report: (k, d, msg) => reports.push(k + ":" + msg)});
      return {elapsed: nowMs() - t0, reports};
    }
    const rSmall = runNetTieErc(10, 50);
    assert.equal(rSmall.reports.length, 2, "ERC reports self-short (NT0) and external short (NT1)");
    assert.ok(rSmall.reports[0].includes("NT0") && rSmall.reports[1].includes("NT1"));
    runNetTieErc(50, 200);
    const tnt1 = runNetTieErc(150, 600).elapsed, tnt4 = runNetTieErc(600, 2400).elapsed;
    assert.ok(tnt4 < Math.max(tnt1 * 10, 250), "net-ties ERC scaling: (150,600) " + tnt1.toFixed(1) + "ms vs (600,2400) " + tnt4.toFixed(1) + "ms");
  }

  // 5f. hierarchy.js duplicate net naming collision scaling + parity (O(K^2) -> O(K)).
  {
    function benchHierarchyDups(k) {
      const top = A.sheet("schematic", "Top"), child = A.sheet("schematic", "Child");
      // Child has one labelled local net "SIG" wired to two pins of a resistor (using local scope via hierarchical)
      const def = {id: "d-r", name: "R", symbol: {pins: [{number: "1", x: 0, y: 0}, {number: "2", x: 10, y: 0}], shapes: []}};
      child.items.push(
        {id: "r1", kind: "part", def: "d-r", ref: "R1", value: "10k", x: 0, y: 0, angle: 0},
        {id: "w1", kind: "wire", points: [[0, 0], [10, 0]]},
        {id: "l1", kind: "netlabel", x: 0, y: 0, text: "SIG"}
      );
      for (let i = 0; i < k; i++) {
        top.items.push({id: "sym-" + i, kind: "sheetsymbol", name: "BLK", sheet: child.id, x: i * 20, y: 0, w: 10, h: 10, entries: []});
      }
      const proj = {format: "atrium", version: 1, name: "HierDup", library: [def], documents: [top, child]};
      const t0 = nowMs();
      const res = H.compile(proj, {scope: "hierarchical"});
      const elapsed = nowMs() - t0;
      assert.equal(res.nets.length, k);
      assert.equal(res.nets[0].name, "SIG");
      if (k > 1) assert.equal(res.nets[1].name, "SIG_BLK");
      if (k > 2) assert.equal(res.nets[2].name, "SIG_2");
      if (k > 3) assert.equal(res.nets[k - 1].name, "SIG_" + (k - 1));
      return elapsed;
    }
    benchHierarchyDups(40);
    const th1 = benchHierarchyDups(150), th4 = benchHierarchyDups(600);
    assert.ok(th4 < Math.max(th1 * 10, 300), "hierarchy duplicate net naming scaling: K=150 " + th1.toFixed(1) + "ms vs K=600 " + th4.toFixed(1) + "ms");
  }

  // 5g. table-data.js axis() merge update oracle parity + scaling (O(M*R) -> O(M+R)).
  {
    function benchTableAxis(rows, merges) {
      let seq = 0;
      const mkId = () => "id" + (++seq);
      const t = TD.create(rows, 4, mkId);
      const mList = [];
      for (let i = 0; i < merges; i++) {
        const r0 = i * 3;
        mList.push({id: mkId(), rows: [t.rows[r0].id, t.rows[r0 + 1].id], columns: [t.columns[0].id, t.columns[1].id]});
      }
      const st = TD.validate({...t, merges: mList});
      const t0 = nowMs();
      const inserted = TD.axis(st, "rows", 1, 2, true, mkId);
      const deleted = TD.axis(inserted, "rows", 1, 2, false, mkId);
      const elapsed = nowMs() - t0;
      assert.equal(inserted.merges[0].rows.length, 4, "merge spanning insert index grows");
      assert.equal(deleted.merges[0].rows.length, 2, "merge spanning delete index shrinks back");
      assert.equal(deleted.merges.length, merges);
      return elapsed;
    }
    benchTableAxis(100, 30);
    const ttd1 = benchTableAxis(800, 250), ttd4 = benchTableAxis(3200, 1000);
    assert.ok(ttd4 < Math.max(ttd1 * 10, 250), "table-data axis() merge scaling: (800,250) " + ttd1.toFixed(1) + "ms vs (3200,1000) " + ttd4.toFixed(1) + "ms");
  }

  // 5h. note-fields.js scanInlineRefs() oracle parity + scaling (O(M^2) -> O(M)).
  {
    function naiveScanInlineRefs(text) {
      const s = String(text ?? ""); if (!s || !s.includes(".")) return [];
      const out = [], occ = [], inOcc = (a, b) => occ.some(([x, y]) => a < y && b > x);
      for (const mm of s.matchAll(/\$(?:\\.|[^$\r\n])+\$/g)) occ.push([mm.index, mm.index + mm[0].length]);
      if (s.includes("{")) for (const m of s.matchAll(/\{([^{}\r\n]{1,512})\}/g)) {
        if (m.index > 0 && s[m.index - 1] === "$" || inOcc(m.index, m.index + m[0].length)) continue;
        const inner = m[1].trim(); if (inner.includes(".")) { out.push({start: m.index, end: m.index + m[0].length, expr: inner, braced: true, lead: ""});
          occ.push([m.index, m.index + m[0].length]); }
      }
      for (const bm of s.matchAll(/(^|[^\w.{@/:])([A-Za-z][A-Za-z0-9_]{0,31})\.([A-Za-z_][A-Za-z0-9_]{0,63})(?![.\w@/:-])/g)) {
        const start = bm.index + bm[1].length, end = bm.index + bm[0].length;
        if (!inOcc(start, end)) out.push({start, end, expr: bm[2] + "." + bm[3], braced: false, lead: bm[1]});
      }
      return out.sort((a, b) => a.start - b.start);
    }
    const sample = "Check $R1.Value + {C1.Value}$ then ${R2.Value} and {U1.Description} plus R3.Value, $x=1$ {R4.Tol} R5.Value";
    assert.deepEqual(NF.scanInlineRefs(sample), naiveScanInlineRefs(sample), "scanInlineRefs exact oracle parity");

    function benchScan(m) {
      const chunks = [];
      for (let i = 0; i < m; i++) chunks.push("$x_" + i + " + R" + i + ".V$ {R" + i + ".Value} R" + i + ".Tol");
      const text = chunks.join(" ");
      const t0 = nowMs();
      const got = NF.scanInlineRefs(text);
      const elapsed = nowMs() - t0;
      assert.equal(got.length, 2 * m);
      return elapsed;
    }
    benchScan(100);
    const tnf1 = benchScan(500), tnf4 = benchScan(2000);
    assert.ok(tnf4 < Math.max(tnf1 * 10, 200), "note-fields scanInlineRefs scaling: M=500 " + tnf1.toFixed(1) + "ms vs M=2000 " + tnf4.toFixed(1) + "ms");
  }
}

console.log("kernel-model-scaling ok");
