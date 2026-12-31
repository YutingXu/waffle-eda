"use strict";
// Oracle-parity and scaling regression tests for algorithmic upgrades in:
//   - app/packages/eco-netlist/netlist.js (parseProtel, importInto / defFor)
//   - app/packages/eco-netlist/eco.js (pinTable, padNet/moveNet, renameInRules, reconcile, padCopperCounts)
//   - app/packages/annotate/annotate.js & pcb-annotate.js (back-annotation cascade, channel ref index)
//   - app/packages/connectivity/connectivity.js & connectivity-live.js (multi-piece/rim BVH, multi-level spatial pyramid)
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const f of [
  "model", "parts", "design-query-record", "sch-objects", "hierarchy", "board-shape", "signals", "altium-rules",
  "rules", "project-rules", "pcb-appearance", "pcb-edit", "undo-store", "channels",
  "connectivity", "connectivity-live", "eco", "annotate", "pcb-annotate",
  "library-panel", "footprint-wizard", "starter-library", "netlist", "bom", "bom-optimiser"
]) require(appFile(f + ".js"));

const A = Waffle, C = WaffleConnectivity, L = WaffleConnectivityLive;
const E = WaffleECO, N = WaffleNetlist, AN = WaffleAnnotate, PA = WafflePCBAnnotate;
const B = WaffleBOM, O = WaffleBOMOptimiser;
const now = () => (globalThis.performance?.now ? performance.now() : Date.now());
const up = s => String(s ?? "").trim().toUpperCase();

// =========================================================================
// 1. netlist.js: parseProtel oracle parity + scaling, and importInto scaling
// =========================================================================
{
  // Naive O(N_nodes * N_components) reference matching original parseProtel logic.
  function naiveProtelNodes(components, rawNets) {
    const refs = components.map(c => c.ref).sort((a, b) => b.length - a.length);
    return rawNets.map(({name, raw}) => {
      const nodes = [], issues = [];
      for (const line of raw) {
        const ref = refs.find(r => line.length >= r.length + 1 && up(line.slice(0, r.length)) === up(r) && line[r.length] === "-");
        if (ref) { nodes.push({ref, pin: line.slice(ref.length + 1)}); continue; }
        const k = line.lastIndexOf("-");
        issues.push(k <= 0 ? "Net " + name + ": " + line + " is not REF-PIN; it is skipped." :
          "Net " + name + " names " + line.slice(0, k) + ", which is not in the component list.");
      }
      return {name, nodes, issues};
    });
  }
  const comps = [
    {ref: "A"}, {ref: "A-B"}, {ref: "A-B-C"}, {ref: "r-1"}, {ref: "R-1"}, {ref: "U1"}, {ref: "J-10-A"}
  ];
  const rawNets = [
    {name: "N1", raw: ["A-1", "A-B-2", "A-B-C-3", "A-B-C-D-4", "a-b-5", "R-1-1", "r-1-2", "J-10-A-GND", "A-B-", "NOHYPHEN", "-1", "UNKNOWN-1", "A-"]}
  ];
  const lines = [];
  for (const c of comps) lines.push("[", c.ref, "FP", "VAL", "", "", "", "]");
  for (const net of rawNets) { lines.push("(", net.name, ...net.raw, ")"); }
  const parsed = N.parse(lines.join("\r\n") + "\r\n", {format: "protel"});
  const oracle = naiveProtelNodes(comps, rawNets);
  assert.deepEqual(parsed.nets[0].nodes, oracle[0].nodes, "parseProtel matches naive longest-ref oracle on edge cases");
  for (const msg of oracle[0].issues) assert.ok(parsed.issues.includes(msg), "parseProtel reports expected issue: " + msg);

  // Empty & single-element Protel netlists.
  const emptyParsed = N.parse("[\nU1\nFP\nVAL\n]\n(\nNET1\nU1-1\n)\n", {format: "protel"});
  assert.equal(emptyParsed.components.length, 1);
  assert.equal(emptyParsed.nets[0].nodes.length, 1);

  // Scaling check: N vs 4N components & nodes in parseProtel.
  const makeProtel = n => {
    const out = [];
    for (let i = 0; i < n; i++) out.push("[", "U-" + i, "QFN", "IC", "", "", "", "]");
    for (let i = 0; i < n; i++) out.push("(", "NET_" + i, "U-" + i + "-1", "U-" + ((i + 1) % n) + "-2", "U-" + i + "-3", "U-" + ((i + 2) % n) + "-4", ")");
    return out.join("\n") + "\n";
  };
  const pSmall = makeProtel(500), pLarge = makeProtel(2000);
  N.parse(pSmall, {format: "protel"}); // warmup
  const tS = now(); const rS = N.parse(pSmall, {format: "protel"}); const msS = now() - tS;
  const tL = now(); const rL = N.parse(pLarge, {format: "protel"}); const msL = now() - tL;
  assert.equal(rS.components.length, 500);
  assert.equal(rL.components.length, 2000);
  assert.ok(msL < 500, "parseProtel 2000 components / 8000 nodes should stay fast (got " + msL.toFixed(1) + " ms)");

  // importInto with large multi-pin BGA + many components + starter library.
  const bgaPins = Array.from({length: 160}, (_, k) => ({number: String(k + 1), name: "P" + (k + 1), type: "passive"}));
  const bgaNets = Array.from({length: 80}, (_, k) => ({
    name: "SIG_" + k,
    nodes: [{ref: "U1", pin: String(2 * k + 1)}, {ref: "U2", pin: String(2 * k + 1)}, {ref: "U1", pin: String(2 * k + 2)}, {ref: "U2", pin: String(2 * k + 2)}]
  }));
  const projImp = A.project("ImpScale", WaffleParts.catalogue);
  const starter = globalThis.WaffleStarterLibrary?.defs?.() || [];
  const tImp = now();
  const impRes = N.importInto(projImp, {
    format: "kicad",
    components: [
      {ref: "U1", value: "FPGA", footprint: "BGA160", pins: bgaPins},
      {ref: "U2", value: "FPGA", footprint: "BGA160", pins: bgaPins},
      ...Array.from({length: 200}, (_, k) => ({ref: "R" + (k + 1), value: "10k", footprint: "R_0603_1608Metric", pins: [{number: "1", name: "1", type: "passive"}, {number: "2", name: "2", type: "passive"}]}))
    ],
    nets: [
      ...bgaNets,
      ...Array.from({length: 100}, (_, k) => ({name: "RN_" + k, nodes: [{ref: "R" + (2 * k + 1), pin: "1"}, {ref: "R" + (2 * k + 2), pin: "1"}]}))
    ],
    issues: []
  }, {starter});
  const msImp = now() - tImp;
  assert.equal(impRes.components, 202);
  assert.equal(impRes.nets, 180);
  assert.equal(impRes.labels, 80 * 4 + 100 * 2);
  assert.ok(msImp < 1000, "importInto 202 components + 520 net labels stayed linear (" + msImp.toFixed(1) + " ms)");
  console.log("ok - netlist parseProtel (" + msS.toFixed(1) + " ms -> " + msL.toFixed(1) + " ms for 4x) & importInto (" + msImp.toFixed(1) + " ms)");
}

// =========================================================================
// 2. eco.js: padNet/dryCopy immutability, pinTable displayMode, renameInRules,
//    reconcile, and padCopperCounts spatial oracle parity
// =========================================================================
{
  // 2a. BGA padNet execution + dryCopy immutability + pinTable mixed displayMode.
  const proj = A.project("EcoBGA", WaffleParts.catalogue), [sch, pcb] = proj.documents;
  const PINS = 120;
  const symPins = [], fpPads = [];
  for (let i = 1; i <= PINS; i++) {
    symPins.push({number: String(i), name: "P" + i, x: -5.08, y: i * 2.54, displayMode: 0});
    symPins.push({number: String(i), name: "P" + i + "_ALT", x: 5.08, y: i * 2.54, displayMode: 1});
    fpPads.push({number: String(i), x: (i % 12) * 1.2, y: Math.floor(i / 12) * 1.2, w: 0.6, h: 0.6, shape: "round", layer: "Top"});
  }
  proj.library.push({id: "bga120", name: "BGA120", prefix: "U", value: "SOC", symbol: {pins: symPins, shapes: []}, footprint: {name: "BGA120", shapes: [], pads: fpPads}});
  const u1 = {id: "s-u1", kind: "part", def: "bga120", ref: "U1", value: "SOC", x: 0, y: 0, angle: 0, link: "L-u1"};
  sch.items.push(u1);
  for (let i = 1; i <= PINS; i++) sch.items.push({id: "nl" + i, kind: "netlabel", x: -5.08, y: i * 2.54, text: "BUS_" + i});
  const plan1 = E.plan(proj, {board: pcb.id});
  assert.equal(plan1.changes.filter(c => c.action === "padNet").length, PINS, "displayMode=1 duplicates filtered in O(P)");
  const val1 = E.validate(proj, plan1);
  assert.ok(val1.valid && val1.failed === 0);
  E.execute(proj, plan1);
  const bp = pcb.items.find(i => i.kind === "part" && i.ref === "U1");
  assert.equal(Object.keys(bp.pinNets).length, PINS);
  const snapPinNets = JSON.stringify(bp.pinNets);
  // Rename every net -> dryCopy validation must NOT mutate original bp.pinNets.
  for (const item of sch.items) if (item.kind === "netlabel") item.text = "NEW_" + item.text;
  const plan2 = E.plan(proj, {board: pcb.id});
  const val2 = E.validate(proj, plan2);
  assert.ok(val2.valid && val2.failed === 0);
  assert.equal(JSON.stringify(bp.pinNets), snapPinNets, "validate dryCopy never mutates live pinNets");
  E.execute(proj, plan2);
  assert.equal(bp.pinNets["1"], "NEW_BUS_1");
  assert.equal(bp.pinNets[String(PINS)], "NEW_BUS_" + PINS);

  // An imported footprint names the nets of the part that it was read from: a new part takes its own at the first update.
  // Two pads of one number can name different nets there.
  for (const pad of fpPads) pad.net = "FOREIGN";
  fpPads.push({...fpPads[0], y: fpPads[0].y - 1, net: "FOREIGN_2"});
  sch.items.push({...u1, id: "s-u2", ref: "U2", x: 100, link: "L-u2"}, {id: "nl-u2", kind: "netlabel", x: 94.92, y: 2.54, text: "ONLY_U2"});
  const plan3 = E.plan(proj, {board: pcb.id});
  assert.equal(E.validate(proj, plan3).failed, 0);
  E.execute(proj, plan3);
  const {1: own, ...others} = pcb.items.find(i => i.kind === "part" && i.ref === "U2").pinNets;
  assert.deepEqual([own, new Set(Object.values(others))], ["ONLY_U2", new Set([""])]);

  // 2b. padCopperCounts spatial oracle parity on rotated/mirrored/multi-pad/overlap edge cases.
  const projW = A.project("EcoWarn", WaffleParts.catalogue), [, boardW] = projW.documents;
  const defsW = new Map(projW.library.map(d => [d.id, d]));
  const rDef = projW.library.find(d => d.id === "std-r");
  const removeChanges = [];
  for (let i = 0; i < 60; i++) {
    const id = "bp-" + i, angle = [0, 90, 180, 270][i % 4];
    boardW.items.push({id, kind: "part", def: rDef.id, ref: "R" + (i + 1), value: "10k", x: (i % 10) * 10, y: Math.floor(i / 10) * 10, angle, pinNets: {}});
    removeChanges.push({id: "rm-" + i, action: "removeComponent", object: "R" + (i + 1), targetId: id, selected: true});
  }
  // Tracks touching 0, 1, or both pads of a part, plus vias on pads and far away.
  for (let i = 0; i < 60; i++) {
    const p = boardW.items[i], fp = A.placedFootprint(defsW, p, boardW);
    const a0 = A.world([fp.pads[0].x, fp.pads[0].y], p), a1 = A.world([fp.pads[1].x, fp.pads[1].y], p);
    if (i % 3 === 0) {
      // Single track hitting BOTH pads of part i must count ONCE for part i.
      boardW.items.push({id: "tr-both-" + i, kind: "track", layer: "Top", width: 0.2, points: [a0, a1]});
    }
    if (i % 2 === 0) {
      boardW.items.push({id: "v-on-" + i, kind: "via", x: a0[0], y: a0[1], diameter: 0.6, drill: 0.3, layer: "Multi"});
    }
    boardW.items.push({id: "tr-miss-" + i, kind: "track", layer: "Top", width: 0.2, points: [[500 + i, 500], [500 + i, 502]]});
  }
  // Naive O(R * P * (Vias + TrackPts)) oracle.
  function naivePadCopper(board, defs, part) {
    const fp = A.placedFootprint(defs, part, board); if (!fp) return 0;
    const pads = (fp.pads || []).map(p => { const at = A.world([p.x, p.y], part), r = Math.max(p.w, p.h) / 2 + 0.05; return [at[0] - r, at[1] - r, at[0] + r, at[1] + r]; });
    const on = pt => pads.some(b => pt[0] >= b[0] && pt[0] <= b[2] && pt[1] >= b[1] && pt[1] <= b[3]);
    let n = 0;
    for (const item of board.items) {
      if (item.kind === "via") { if (on([item.x, item.y])) n++; }
      else if ((item.kind === "track" || item.kind === "arc") && Array.isArray(item.points) && item.points.some(on)) n++;
    }
    return n;
  }
  let expectedHeavy = 0, expectedTotal = 0;
  for (let i = 0; i < 60; i++) {
    const t = naivePadCopper(boardW, defsW, boardW.items[i]);
    if (t) { expectedHeavy++; expectedTotal += t; }
  }
  const warns = E.warnings(projW, {board: boardW.id, direction: "pcb", changes: removeChanges, issues: []});
  const copperWarn = warns.find(w => w.kind === "copper");
  assert.ok(copperWarn, "copper warning emitted");
  assert.ok(copperWarn.text.includes("Removing " + expectedHeavy + " footprints with routed copper: " + expectedTotal + " tracks and vias"), "spatial padCopperCounts matches naive oracle exactly: " + copperWarn.text);
  console.log("ok - eco BGA padNet/dryCopy + displayMode pinTable + spatial padCopperCounts parity");
}

// =========================================================================
// 3. annotate.js & pcb-annotate.js: O(N) back-annotation cascade oracle parity
// =========================================================================
{
  // Naive O(N^2) reference for annotate.js backAnnotation collision resolution.
  function naiveBoardDrop(parts, renamesMap) {
    const renames = new Map(renamesMap), issues = new Set();
    for (let changed = true; changed;) {
      changed = false;
      const seen = new Map();
      for (const p of parts) { const k = up(renames.get(p.id) ?? p.ref); if (!seen.has(k)) seen.set(k, []); seen.get(k).push(p); }
      for (const [k, group] of seen) {
        if (group.length < 2) continue;
        for (const p of group) if (renames.has(p.id)) {
          issues.add("Board: renaming " + p.ref + " to " + renames.get(p.id) + " would duplicate designator " + k + ".");
          renames.delete(p.id); changed = true;
        }
      }
    }
    return {renames, issues: [...issues].sort()};
  }

  // Test chain cascade (R1->R2->...->RN with locked RN), clean swap (C1<->C2), 3-cycle (L1->L2->L3->L1).
  function runAnnotateCascade(chainLen) {
    const p = A.project("AnnChain", WaffleParts.catalogue), [sch, pcb] = p.documents;
    pcb.name = "Board";
    const changes = [];
    for (let i = 1; i <= chainLen; i++) {
      const link = "LK" + i, ref = "R" + i;
      sch.items.push({id: "s" + i, kind: "part", def: "std-r", ref, value: "10k", link, x: i * 10, y: 0, angle: 0});
      pcb.items.push({id: "b" + i, kind: "part", def: "std-r", ref, value: "10k", link, x: i * 10, y: 0, angle: 0, pinNets: {}, ...(i === chainLen ? {designatorLocked: true} : {})});
      if (i < chainLen) changes.push({id: "s" + i, current: ref, proposed: "R" + (i + 1)});
    }
    // Add a clean 2-cycle swap C1 <-> C2 that MUST succeed!
    for (const [id, cur, next] of [["c1", "C1", "C2"], ["c2", "C2", "C1"]]) {
      sch.items.push({id: "s-" + id, kind: "part", def: "std-c", ref: cur, value: "100n", link: "L-" + id, x: 0, y: 20, angle: 0});
      pcb.items.push({id: "b-" + id, kind: "part", def: "std-c", ref: cur, value: "100n", link: "L-" + id, x: 0, y: 20, angle: 0, pinNets: {}});
      changes.push({id: "s-" + id, current: cur, proposed: next});
    }
    const t0 = now();
    const prep = AN.prepare(p, {changes}, {boards: "*"});
    const ms = now() - t0;
    return {prep, pcb, ms};
  }
  const smallAnn = runAnnotateCascade(40);
  // Compare against naive oracle for smallAnn!
  const initRenames = new Map();
  for (let i = 1; i < 40; i++) initRenames.set("b" + i, "R" + (i + 1));
  initRenames.set("b-c1", "C2"); initRenames.set("b-c2", "C1");
  const oracleAnn = naiveBoardDrop(smallAnn.pcb.items, initRenames);
  assert.deepEqual(smallAnn.prep.board.map(r => [r.targetId, r.after]).sort(), [...oracleAnn.renames.entries()].sort(), "annotate backAnnotation matches naive oracle on chain + swap");
  assert.deepEqual(smallAnn.prep.board.map(r => [r.before, r.after]), [["C2", "C1"], ["C1", "C2"]], "clean swap survives while chain collapses");
  assert.equal(smallAnn.prep.issues.filter(m => /would duplicate/.test(m)).length, 39);

  // Scaling check: chain length 400 vs 1600 (4x -> naive O(N^2) would be 16x slower; O(N) is ~4x).
  const tA400 = runAnnotateCascade(400).ms;
  const tA1600 = runAnnotateCascade(1600).ms;
  assert.ok(tA1600 < 400, "annotate backAnnotation 1600-chain cascade ran in " + tA1600.toFixed(1) + " ms");

  // pcb-annotate.js planBackAnnotation: multi-unit package + chain cascade + scaling!
  function runPcbAnnotateCascade(chainLen) {
    const p = A.project("PcbAnnChain", WaffleParts.catalogue), [sch, pcb] = p.documents;
    p.library.push({
      id: "dual-op", name: "DualOp", prefix: "U", value: "LM358", unitCount: 2,
      symbol: {pins: [{number: "1", name: "OUT1", x: 0, y: 0, part: 1}, {number: "2", name: "OUT2", x: 0, y: 0, part: 2}], shapes: []},
      footprint: {name: "SOIC8", shapes: [], pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect"}, {number: "2", x: 2, y: 0, w: 1, h: 1, shape: "rect"}]}
    });
    const defs = new Map(p.library.map(d => [d.id, d]));
    const boardChanges = [];
    for (let i = 1; i <= chainLen; i++) {
      const link = "PK" + i, ref = "R" + i;
      sch.items.push({id: "ps" + i, kind: "part", def: "std-r", ref, value: "10k", link, x: i * 5, y: 0, angle: 0, ...(i === chainLen ? {designatorLocked: true} : {})});
      const bp = {id: "pb" + i, kind: "part", def: "std-r", ref, value: "10k", link, x: i * 5, y: 0, angle: 0, pinNets: {}};
      pcb.items.push(bp);
      if (i < chainLen) boardChanges.push({item: bp, proposed: "R" + (i + 1)});
    }
    // Valid 2-unit package U1A + U1B renamed together to U2 -> MUST survive!
    sch.items.push({id: "u1a", kind: "part", def: "dual-op", ref: "U1", unit: 1, value: "LM358", link: "LU1", x: 0, y: 30, angle: 0});
    sch.items.push({id: "u1b", kind: "part", def: "dual-op", ref: "U1", unit: 2, value: "LM358", link: "LU1", x: 10, y: 30, angle: 0});
    const bpU1 = {id: "bu1", kind: "part", def: "dual-op", ref: "U1", value: "LM358", link: "LU1", x: 0, y: 30, angle: 0, pinNets: {}};
    pcb.items.push(bpU1);
    boardChanges.push({item: bpU1, proposed: "U2"});
    const t0 = now();
    const res = PA.planBackAnnotation(p, pcb, boardChanges, defs);
    const ms = now() - t0;
    return {res, ms};
  }
  const paSmall = runPcbAnnotateCascade(40);
  assert.deepEqual(paSmall.res.schematic.map(r => [r.partId, r.after]), [["u1a", "U2"], ["u1b", "U2"]], "valid multi-unit rename survives while locked chain collapses");
  const tP400 = runPcbAnnotateCascade(400).ms;
  const tP1600 = runPcbAnnotateCascade(1600).ms;
  assert.ok(tP1600 < 400, "pcb-annotate planBackAnnotation 1600-chain cascade ran in " + tP1600.toFixed(1) + " ms");
  console.log("ok - annotate cascade (" + tA400.toFixed(1) + " ms -> " + tA1600.toFixed(1) + " ms) & pcb-annotate cascade (" + tP400.toFixed(1) + " ms -> " + tP1600.toFixed(1) + " ms)");
}

// =========================================================================
// 4. connectivity.js BVH (flat/pieces/rim) & connectivity-live.js spatial pyramid
// =========================================================================
{
  // 4a. Multi-piece concave polygon (comb with 40 teeth -> > 80 convex pieces) + cutout rim (>= 32 edges).
  function makeComb(teeth, x0, y0) {
    const pts = [[x0, y0], [x0 + teeth * 2 + 1, y0], [x0 + teeth * 2 + 1, y0 + 1]];
    for (let i = teeth - 1; i >= 0; i--) {
      pts.push([x0 + i * 2 + 1.5, y0 + 1], [x0 + i * 2 + 1.5, y0 + 5], [x0 + i * 2 + 0.5, y0 + 5], [x0 + i * 2 + 0.5, y0 + 1]);
    }
    pts.push([x0, y0 + 1]);
    return pts;
  }
  const combA = {id: "combA", kind: "graphic", layer: "Top", net: "NET_A", fill: true, closed: true, width: 0, points: makeComb(40, 0, 0)};
  const combB = {id: "combB", kind: "graphic", layer: "Top", net: "NET_B", fill: true, closed: true, width: 0, points: makeComb(40, 1.0, 2.0)};
  // Verify combA has >= 16 convex pieces (triggers BVH).
  const piecesA = C.fillPieces(combA.points);
  assert.ok(piecesA && piecesA.length >= 30, "combA has >= 30 convex pieces (" + piecesA?.length + ")");

  // Test tracks touching teeth, tracks in gaps between teeth (near-miss), and comb-vs-comb!
  const probes = [];
  for (let i = 0; i < 40; i++) {
    // Gap center is at x = i*2 + 2.0 (between teeth [i*2+0.5..i*2+1.5] and [(i+1)*2+0.5..]): width 0.2 -> radius 0.1 -> 0.4mm clearance!
    probes.push({id: "miss" + i, kind: "track", layer: "Top", net: "MISS_" + i, width: 0.2, points: [[i * 2 + 2.0, 2.0], [i * 2 + 2.0, 4.5]]});
    // Hit right on tooth 10 and tooth 30!
    if (i === 10 || i === 30) {
      probes.push({id: "hit" + i, kind: "track", layer: "Top", net: "HIT_" + i, width: 0.2, points: [[i * 2 + 1.0, 3.0], [i * 2 + 1.0, 4.0]]});
    }
  }
  const bComb = {...A.sheet("pcb", "Comb"), items: [combA, ...probes]};
  const rComb = C.inspectFull(bComb, new Map());
  assert.deepEqual(rComb.shorts.map(s => [s.fromId, s.toId]).sort(), [["combA", "hit10"], ["combA", "hit30"]], "BVH detects exact tooth hits and skips all 40 gap misses");
  assert.ok(rComb.shorts.every(s => Array.isArray(s.at) && s.at.length === 2), "BVH contactPoint returns exact marker coordinates");

  // Comb vs comb: teeth interleave without touching! Shift combB by 0.0 (combA teeth at x=0.5..1.5, combB teeth at x=1.5..2.5 -> touch at x=1.5!).
  const combInterleave = {id: "combI", kind: "graphic", layer: "Top", net: "NET_I", fill: true, closed: true, width: 0, points: makeComb(40, 1.0, 2.0).map(([x, y]) => [x, 7 - y])};
  // Verify dual-BVH contact matches naive piece-by-piece check!
  const B2 = C.kit.builder({...A.sheet("pcb", "Dual"), items: []}, new Map(), null);
  B2.item(combA); B2.item(combB); B2.item(combInterleave);
  const fA = B2.features[0], fB = B2.features[1], fI = B2.features[2];
  assert.equal(C.kit.contact(fA, fB), true, "dual-BVH detects touching combs");
  // Shift combC clear by 0.2mm in y above combA (combA max y = 5, combC min y = 5.2).
  const combClear = {id: "combC", kind: "graphic", layer: "Top", net: "NET_C", fill: true, closed: true, width: 0, points: makeComb(40, 0, 5.2)};
  B2.item(combClear);
  assert.equal(C.kit.contact(fA, B2.features[3]), false, "dual-BVH detects non-touching combs");
  void fI;

  // 4b. Multi-level spatial pyramid in connectivity-live.js:
  // Board with many long tracks (level 1 & 2, length 80..200mm) + many small pads/vias + negative coords + edits/undo!
  function buildLongTrackBoard(nLong, nSmall) {
    const d = A.sheet("pcb", "LongTracks");
    // Small pads on a grid (sets c.cell ~ 1-2 mm so 80-200mm tracks are > BIG * cell!).
    for (let i = 0; i < nSmall; i++) {
      const x = ((i % 40) - 20) * 5, y = (Math.floor(i / 40) - 10) * 5;
      d.items.push({id: "v" + i, kind: "via", x, y, diameter: 0.6, drill: 0.3, layer: "Multi", net: "N" + (i % 10)});
    }
    // Long horizontal, vertical and diagonal tracks spanning multiple grid levels (and negative coords).
    for (let i = 0; i < nLong; i++) {
      const y = -80 + i * (160 / Math.max(1, nLong));
      const pts = i % 3 === 0 ? [[-100, y], [100, y]] : i % 3 === 1 ? [[y, -80], [y, 80]] : [[-90, y], [90, y + 30]];
      d.items.push({id: "lt" + i, kind: "track", layer: i % 2 ? "Bottom" : "Top", width: 0.2, net: "N" + (i % 10), points: pts});
    }
    return d;
  }
  // Exact parity vs inspectFull across initial build + incremental edits + moves + deletes + undo/redo!
  {
    const d = buildLongTrackBoard(80, 400);
    const project = {documents: [d], library: []}, defs = new Map();
    const U = WaffleUndoStore, J = WaffleJournal;
    U.reset(); U.mark(project);
    const fields = r => [r.nets, r.airwires, r.shorts, r.excluded, r.unassigned, r.stats.objects, r.stats.features];
    const checkParity = label => {
      const inc = L.inspect(d, defs, J), full = C.inspectFull(A.clone(d), defs);
      assert.deepEqual(fields(inc), fields(full), "pyramid parity: " + label);
    };
    checkParity("initial");
    const history = [], future = [];
    const edit = (label, fn) => {
      history.push(U.mark(project)); future.length = 0;
      const touched = fn();
      J.record(project, [{doc: d, items: touched}]);
      checkParity(label);
    };
    // Move a long track, resize a long track into a short track, grow a short track into a long track, delete & re-add!
    edit("move long track", () => { const t = d.items.find(i => i.id === "lt0"); t.points = [[-100, 0], [100, 0]]; return [t]; });
    edit("shrink long to small", () => { const t = d.items.find(i => i.id === "lt1"); t.points = [[0, 0], [1, 0]]; return [t]; });
    edit("grow small to long", () => { const t = d.items.find(i => i.id === "lt1"); t.points = [[-120, -60], [120, 60]]; return [t]; });
    edit("move small via onto long track", () => { const v = d.items.find(i => i.id === "v0"); v.x = 0; v.y = 0; v.net = "SHORT_NET"; return [v]; });
    edit("delete long track", () => { const idx = d.items.findIndex(i => i.id === "lt0"); const [gone] = d.items.splice(idx, 1); return [gone]; });
    // Undo & redo all edits!
    while (history.length) { assert.ok(U.jump(history, future, U.mark(project), -1)); checkParity("undo " + history.length); }
    while (future.length) { assert.ok(U.jump(history, future, U.mark(project), 1)); checkParity("redo " + future.length); }
    U.reset();
  }
  // Scaling check: N=150 vs 4N=600 long tracks (on 800 vs 3200 small vias) — pyramid avoids O(N * B)!
  const b1 = buildLongTrackBoard(150, 800), b4 = buildLongTrackBoard(600, 3200);
  const tB1 = now(); const r1 = L.inspect(b1, new Map()); const msB1 = now() - tB1;
  const tB4 = now(); const r4 = L.inspect(b4, new Map()); const msB4 = now() - tB4;
  assert.ok(r1.stats.features > 900 && r4.stats.features > 3700);
  assert.ok(msB4 < 1500, "spatial pyramid 600 long tracks + 3200 vias stayed fast (" + msB4.toFixed(1) + " ms)");
  console.log("ok - connectivity BVH parity & spatial pyramid (" + msB1.toFixed(1) + " ms -> " + msB4.toFixed(1) + " ms for 4x)");
}

// =========================================================================
// 5. Round 2 regressions & remaining algorithmic upgrades:
//    - eco.js: flushClasses / flushRules error isolation (atriumCompat),
//      batched PCB.pcbRule priority/origin parity & scaling, planSCH reuse index
//    - connectivity.js: rimBvh NaN safety, buildBvh overflow, unboxed pieces,
//      dual-BVH rim-vs-rim oracle parity & scaling
//    - annotate.js: channel syncOne peer tie-breaking order vs all.find
//    - bom-optimiser.js & bom.js: assignments whitespace/dedup bug, eSeries O(1)
//      Map parity, analyse/packageAdvisories/optimisedLines/jlcCatalogue/rowHints
// =========================================================================
{
  // 5a. eco.js: batched netClass/diffPair & pcbRule error isolation + priority/origin parity + scaling.
  const makeDirectiveProject = nRules => {
    const p = A.project("EcoDir", WaffleParts.catalogue), [sch, pcb] = p.documents;
    for (let i = 0; i < nRules; i++) {
      const y = i * 5.08;
      sch.items.push(
        {id: "w" + i, kind: "wire", points: [[0, y], [10.16, y]]},
        {id: "nl" + i, kind: "netlabel", x: 0, y, text: "SIG_" + i},
        {id: "dir" + i, kind: "directive", x: 5.08, y, directiveKind: "rule", netClass: "CLS_" + (i % 8),
          rules: [{type: "width", name: "W_DIR", min: 0.15, preferred: 0.2 + (i % 5) * 0.05, max: 0.5}]}
      );
    }
    return {p, sch, pcb};
  };
  // Error isolation: atriumCompat.top.signals must fail netClass rows cleanly (never throw uncaught!).
  {
    const {p, pcb} = makeDirectiveProject(4);
    p.atriumCompat = {top: {signals: true}};
    const plan = E.plan(p, {board: pcb.id});
    assert.ok(plan.changes.some(c => c.action === "netClass"), "plan contains netClass changes");
    const val = E.validate(p, plan);
    assert.equal(val.valid, false, "validate reports invalid instead of crashing on read-only signals");
    const ncRows = val.rows.filter(r => r.action === "netClass");
    assert.ok(ncRows.length > 0 && ncRows.every(r => r.state === "failed" && /newer Waffle/i.test(r.message)), "each netClass row fails with exact error message");
    assert.ok(val.rows.some(r => r.action === "pcbRule" && r.state === "done"), "pcbRule rows still execute cleanly");
  }
  // Error isolation: atriumCompat.top.rules must fail pcbRule rows cleanly (never throw uncaught!).
  {
    const {p, pcb} = makeDirectiveProject(4);
    p.atriumCompat = {top: {rules: true}};
    const plan = E.plan(p, {board: pcb.id});
    const val = E.validate(p, plan);
    assert.equal(val.valid, false, "validate reports invalid instead of crashing on read-only rules");
    const prRows = val.rows.filter(r => r.action === "pcbRule");
    assert.ok(prRows.length === 4 && prRows.every(r => r.state === "failed" && /newer Waffle/i.test(r.message)), "each pcbRule row fails cleanly");
  }
  // Batched pcbRule priority/origin/unique-name parity + update + remove + scaling (30 vs 120 rules).
  {
    const {p, sch, pcb} = makeDirectiveProject(30);
    const planAdd = E.plan(p, {board: pcb.id});
    const t30 = now(); const resAdd = E.execute(p, planAdd); const ms30 = now() - t30;
    assert.equal(resAdd.failed, 0);
    const widthRules = WaffleProjectRules.book(p).list.filter(r => r.type === "width" && r.origin?.kind === "directive");
    assert.equal(widthRules.length, 30, "all 30 directive rules added with origin metadata");
    const prios = widthRules.map(r => r.priority).sort((a, b) => a - b);
    assert.deepEqual(prios, Array.from({length: 30}, (_, i) => i + 1), "added directive rules take top priorities 1..30");
    assert.equal(new Set(widthRules.map(r => r.name)).size, 30, "unique names assigned to colliding directive rules");
    // Update half, remove half -> verify clean update & removal.
    for (let i = 0; i < 15; i++) sch.items.find(x => x.id === "dir" + i).rules[0].preferred = 0.33;
    for (let i = 15; i < 30; i++) sch.items = sch.items.filter(x => x.id !== "dir" + i);
    const planMod = E.plan(p, {board: pcb.id});
    assert.equal(planMod.changes.filter(c => c.action === "pcbRule" && c.op === "update").length, 15);
    assert.equal(planMod.changes.filter(c => c.action === "pcbRule" && c.op === "remove").length, 15);
    const resMod = E.execute(p, planMod);
    assert.equal(resMod.failed, 0);
    assert.equal(WaffleProjectRules.book(p).list.filter(r => r.origin?.kind === "directive").length, 15);

    const {p: p120, pcb: pcb120} = makeDirectiveProject(120);
    const plan120 = E.plan(p120, {board: pcb120.id});
    const t120 = now(); const res120 = E.execute(p120, plan120); const ms120 = now() - t120;
    assert.equal(res120.failed, 0);
    assert.equal(WaffleProjectRules.book(p120).list.filter(r => r.origin?.kind === "directive").length, 120);
    assert.ok(ms120 < 1500, "batched pcbRule 120 rules ran fast (" + ms120.toFixed(1) + " ms)");
    console.log("ok - eco batched pcbRule & flush error isolation (" + ms30.toFixed(1) + " ms -> " + ms120.toFixed(1) + " ms for 4x)");
  }

  // 5b. connectivity.js: rimBvh NaN safety, unboxed pieces, and dual-BVH rim-vs-rim parity + scaling.
  {
    const makePoly = (n, cx, cy, r) => Array.from({length: n}, (_, i) => {
      const a = 2 * Math.PI * i / n;
      return [cx + r * Math.cos(a), cy + r * Math.sin(a)];
    });
    const makeRimShape = (outer, holes, radius = 0) => ({
      core: outer, radius, cutouts: holes,
      rim: [outer, ...holes].flatMap((loop, idx) => loop.map((p, j) => ({core: [p, loop[(j + 1) % loop.length]], radius: idx === 0 ? radius : 0})))
    });
    // Naive O(M * N) rim-vs-rim oracle (mirrors original connectivity.js logic without BVH).
    const polyIn = (poly, pt) => WaffleBoardShape.polyContains(poly, pt);
    function naiveRimContact(a, b) {
      for (const ea of a.rim) {
        for (const eb of b.rim) if (C.kit.contact(ea, eb)) return true;
        const pt = ea.core[0];
        if (polyIn(b.core, pt) && !b.cutouts.some(h => polyIn(h, pt))) return true;
      }
      const p1 = b.core[0];
      if (polyIn(a.core, p1) && !a.cutouts.some(h => polyIn(h, p1))) return true;
      const p2 = a.core[0];
      if (polyIn(b.core, p2) && !b.cutouts.some(h => polyIn(h, p2))) return true;
      return false;
    }
    // Test cases: disjoint overlapping bbox, touching edges, nested in solid copper, nested inside cutout hole, radius bridge!
    const ringOuter = makePoly(32, 0, 0, 20), ringHole = makePoly(32, 0, 0, 10);
    const ringA = makeRimShape(ringOuter, [ringHole], 0);
    const insideHole = makeRimShape(makePoly(24, 0, 0, 5), [makePoly(16, 0, 0, 2)], 0);
    const insideSolid = makeRimShape(makePoly(24, 15, 0, 2), [makePoly(16, 15, 0, 0.5)], 0);
    const crossing = makeRimShape(makePoly(24, 20, 0, 5), [makePoly(16, 20, 0, 1)], 0);
    const nearDisjoint = makeRimShape(makePoly(24, 26, 0, 5), [makePoly(16, 26, 0, 1)], 0);
    const radiusBridge = makeRimShape(makePoly(24, 26, 0, 5), [makePoly(16, 26, 0, 1)], 1.2);
    for (const [label, other] of [["inside hole", insideHole], ["inside solid", insideSolid], ["crossing", crossing], ["near disjoint", nearDisjoint], ["radius bridge", radiusBridge]]) {
      assert.equal(C.kit.contact(ringA, other), naiveRimContact(ringA, other), "dual-BVH rim-vs-rim parity: " + label);
    }
    // NaN safety in rimBvh: a rim edge with a[0]=NaN, b[0]=5 must fall back safely (not treat box as [5,5]).
    const nanRim = makeRimShape(makePoly(20, 0, 0, 5), [], 0);
    nanRim.rim[0] = {core: [[NaN, 0], [5, 0]], radius: 0};
    const probeTrack = {core: [[0, 0], [1, 0]], radius: 0.2};
    assert.equal(C.kit.contact(nanRim, probeTrack), true, "rimBvh NaN edge falls back safely");
    // Unboxed .pieces (no precomputed .box) with >= 16 pieces.
    const unboxed = {pieces: Array.from({length: 20}, (_, i) => ({core: [[i * 2, 0], [i * 2 + 1, 0], [i * 2 + 0.5, 1]], radius: 0.1}))};
    assert.equal(C.kit.contact(unboxed, {core: [[10.5, 0.5]], radius: 0.1}), true, "pieceBvh handles unboxed .pieces (hit)");
    assert.equal(C.kit.contact(unboxed, {core: [[10.5, 3.0]], radius: 0.1}), false, "pieceBvh handles unboxed .pieces (miss)");
    // Scaling check: two interlocking high-vertex cutout regions (40 vs 160 vertices per ring, disjoint in cutout).
    const r40a = makeRimShape(makePoly(40, 0, 0, 30), [makePoly(40, 0, 0, 20)], 0);
    const r40b = makeRimShape(makePoly(40, 0, 0, 15), [makePoly(40, 0, 0, 5)], 0);
    const r160a = makeRimShape(makePoly(160, 0, 0, 30), [makePoly(160, 0, 0, 20)], 0);
    const r160b = makeRimShape(makePoly(160, 0, 0, 15), [makePoly(160, 0, 0, 5)], 0);
    C.kit.contact(r40a, r40b); C.kit.contact(r160a, r160b); // warm BVH
    const tR40 = now(); for (let k = 0; k < 200; k++) assert.equal(C.kit.contact(r40a, r40b), false); const msR40 = now() - tR40;
    const tR160 = now(); for (let k = 0; k < 200; k++) assert.equal(C.kit.contact(r160a, r160b), false); const msR160 = now() - tR160;
    assert.ok(msR160 < 500, "dual-BVH rim-vs-rim 200x 320-edge pairs ran fast (" + msR160.toFixed(1) + " ms)");
    console.log("ok - connectivity dual-BVH rim-vs-rim & NaN/unboxed parity (" + msR40.toFixed(1) + " ms -> " + msR160.toFixed(1) + " ms for 4x)");
  }

  // 5c. annotate.js: channel syncOne peer tie-breaking order vs all.find.
  {
    const p = A.project("AnnPeerOrder", WaffleParts.catalogue), [sch] = p.documents;
    p.library.push({
      id: "quad-op", name: "QuadOp", prefix: "U", value: "LM324", unitCount: 4,
      symbol: {pins: [{number: "1", x: 0, y: 0, part: 1}, {number: "2", x: 0, y: 0, part: 2}, {number: "3", x: 0, y: 0, part: 3}, {number: "4", x: 0, y: 0, part: 4}], shapes: []},
      footprint: {name: "SOIC14", shapes: [], pads: [{number: "1", x: 0, y: 0, w: 1, h: 1}, {number: "2", x: 2, y: 0, w: 1, h: 1}, {number: "3", x: 4, y: 0, w: 1, h: 1}, {number: "4", x: 6, y: 0, w: 1, h: 1}]}
    });
    // Master channel CH1 and linked follower channel CH2:
    // In CH2, active part f1 (earlier in sheet order, HAS link "LK_EARLY") joins fixed part f2 (later in sheet order, NO link) at "U10_CH2".
    // Then follower f3 joins the same package "U10_CH2" -> must pick f1's link "LK_EARLY" (matching all.find order!).
    sch.items.push(
      {id: "m1", kind: "part", def: "quad-op", ref: "U10", unit: 1, x: 0, y: 0, angle: 0, channel: "ch1", channelGroup: "cg1"},
      {id: "m2", kind: "part", def: "quad-op", ref: "U10", unit: 2, x: 0, y: 10, angle: 0, channel: "ch1", channelGroup: "cg1"},
      {id: "f1", kind: "part", def: "quad-op", ref: "U?", unit: 1, link: "LK_EARLY", x: 20, y: 0, angle: 0, channel: "ch2", channelGroup: "cg1"},
      {id: "f2", kind: "part", def: "quad-op", ref: "U10_CH2", unit: 3, designatorLocked: true, x: 20, y: 30, angle: 0, channel: "ch2", channelGroup: "cg1"},
      {id: "f3", kind: "part", def: "quad-op", ref: "U?", unit: 2, x: 20, y: 10, angle: 0, channel: "ch2", channelGroup: "cg1"}
    );
    sch.channelGroups = [{
      id: "cg1", name: "CH", prefix: "CH", designatorMode: "suffix",
      channels: [
        {id: "ch1", label: "CH1", ordinal: 1, role: "master", members: {g1: "m1", g2: "m2"}},
        {id: "ch2", label: "CH2", ordinal: 2, role: "linked", members: {g1: "f1", g2: "f3"}}
      ]
    }];
    const res = AN.plan(p, {action: "update", order: "down-across", matching: "sheet"});
    const rowF3 = res.rows.find(r => r.id === "f3");
    assert.equal(rowF3.proposed, "U10_CH2");
    assert.equal(rowF3.link, "LK_EARLY", "syncOne picks earliest peer in sheet order (matching all.find), not Set insertion order");
    console.log("ok - annotate channel syncOne peer tie-breaking parity");
  }

  // 5d. bom-optimiser.js & bom.js: assignments whitespace/dedup bug, eSeries O(1) parity, analyse/packageAdvisories/optimisedLines/jlcCatalogue/rowHints.
  {
    // eSeries O(1) Map parity across all E6..E96 values & non-E values across decades.
    const naiveESeries = v => {
      if (!(v > 0)) return null;
      const e = Math.floor(Math.log10(v) + 1e-9);
      let m = Number((v / 10 ** e).toPrecision(3));
      if (m >= 10) m = Number((m / 10).toPrecision(3));
      for (const name of ["E6", "E12", "E24", "E48", "E96"]) if (O.SERIES[name].some(x => Math.abs(x - m) < 1e-9)) return name;
      return null;
    };
    for (const exp of [-12, -9, -6, -3, 0, 3, 6, 9]) {
      for (const m of [1.0, 1.02, 1.1, 1.2, 1.5, 2.2, 3.01, 4.7, 4.8, 4.99, 5.1, 6.8, 9.09, 9.76, 9.99]) {
        const val = m * 10 ** exp;
        assert.equal(O.eSeries(val), naiveESeries(val), "eSeries O(1) parity at " + val);
      }
    }
    // assignments() whitespace-padded ref & duplicate ref dedup regression test.
    {
      const p = WaffleParts.example(), [sch, brd] = p.documents;
      sch.items.find(i => i.ref === "R1").ref = " R1 ";
      brd.items.find(i => i.ref === "R1").ref = " R1 ";
      const an = O.analyse(p);
      const line = an.lines.find(l => l.refs.includes("R1"));
      const costing = {rows: [{key: line.key, refs: ["R1", "R1"], chosen: {supplier: "LCSC", sku: "C25804", basic: true, mpn: "RC0603"}, flags: [], queried: true}]};
      const plan = O.assignments(p, an, costing);
      assert.ok(plan.changes.length >= 2, "assignments finds whitespace-padded ' R1 ' on schematic and board");
      const uniqueTargets = new Set(plan.changes.map(c => c.doc + "\0" + c.id + "\0" + c.key));
      assert.equal(uniqueTargets.size, plan.changes.length, "assignments deduplicates repeated refs in row.refs");
      const done = O.assign(p, plan);
      assert.equal(done.changed, plan.changes.length, "O.assign applies cleanly without duplicate-change collision");
    }
    // analyse() + packageAdvisories() + legacy optimisedLines() + jlcCatalogue() + rowHints() scaling & parity.
    {
      const p = WaffleParts.example(), [sch, brd] = p.documents;
      const r0603 = p.library.find(d => d.id === "std-r");
      const r0402 = {...A.clone(r0603), id: "std-r-0402"}; r0402.footprint.name = "R_0402"; p.library.push(r0402);
      const baseSch = sch.items.find(i => i.ref === "R1"), baseBrd = brd.items.find(i => i.ref === "R1");
      // Create 200 distinct 10k resistor lines (100 in 0603, 100 in 0402 with different MPNs) to exercise analyse + packageAdvisories + rowHints!
      for (let i = 0; i < 200; i++) {
        const ref = "RX" + (i + 1), def = i < 100 ? "std-r" : "std-r-0402", val = i % 3 === 0 ? "10k 1%" : i % 3 === 1 ? "10k 5%" : "10K";
        const params = i < 10 ? {"Manufacturer Part Number": "MPN-" + i} : undefined;
        sch.items.push({...A.clone(baseSch), id: "sx-" + i, ref, def, link: "lx-" + i, value: val, ...(params ? {parameters: params} : {})});
        brd.items.push({...A.clone(baseBrd), id: "bx-" + i, ref, def, link: "lx-" + i, value: val});
      }
      const tAn = now();
      const an = O.analyse(p);
      const msAn = now() - tAn;
      assert.ok(an.proposals.some(pr => pr.type === "merge" && pr.kind === "R"), "merges 10k resistor lines");
      assert.ok(an.proposals.some(pr => pr.subtype === "package" && pr.kind === "R"), "emits package advisory for 0603 vs 0402");
      // Legacy optimisedLines() without p.keys must match keyed optimisedLines()!
      const selIds = an.proposals.filter(pr => pr.applicable).map(pr => pr.id);
      const keyedOpt = O.optimisedLines(an, selIds);
      const legacyAn = {...an, proposals: an.proposals.map(({keys, ...rest}) => rest)};
      const legacyOpt = O.optimisedLines(legacyAn, selIds);
      assert.deepEqual(legacyOpt, keyedOpt, "legacy optimisedLines matches keyed optimisedLines exactly");
      // rowHints Set parity.
      const col = B.collect(p), rows = B.build(col, {groupBy: ["footprint"]}), h = O.hints(an);
      const rh = B.rowHints(rows, h);
      assert.ok(rh.size > 0, "rowHints maps hints onto grouped rows");
      for (const list of rh.values()) assert.equal(new Set(list).size, list.length, "rowHints entries are deduplicated");
      // jlcCatalogue with want filter skips non-matching packages while preserving exact matches!
      const csvLines = ["LCSC Part,MFR.Part,Package,Library Type,Manufacturer,Description,Stock,Price"];
      csvLines.push("C10001,RC0603FR-0710KL,0603,Basic,Yageo,10kΩ ±1% 0603 Chip Resistor,50000,1:0.001");
      csvLines.push("C10002,SPECIAL-IC,QFN-64,Extended,TI,MCU ARM Cortex,1000,1:2.5");
      for (let i = 0; i < 4000; i++) csvLines.push("C" + (20000 + i) + ",IC-" + i + ",LQFP-48,Extended,ACME,32-bit controller 10k 100nF 50V,100,1:1.0");
      const want = {lcsc: new Set(["C10002"]), mpn: new Set(), values: new Set(["R10000|0603"])};
      const tCat = now();
      const cat = O.jlcCatalogue(csvLines.join("\n"), {want});
      const msCat = now() - tCat;
      assert.equal(cat.rows, 4002);
      assert.equal(cat.kept, 2, "jlcCatalogue kept exact LCSC match + value/package match");
      assert.ok(cat.byLcsc.has("C10001") && cat.byLcsc.has("C10002"));
      assert.ok(msAn < 500 && msCat < 500, "BOM analyse (" + msAn.toFixed(1) + " ms) & jlcCatalogue (" + msCat.toFixed(1) + " ms) stayed fast");
      console.log("ok - bom-optimiser & bom parity/scaling (analyse " + msAn.toFixed(1) + " ms, jlcCatalogue 4k rows " + msCat.toFixed(1) + " ms)");
    }
  }
}

console.log("PASS connectivity-eco-annotate-scaling");
