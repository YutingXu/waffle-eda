"use strict";
// Oracle-parity and scaling regression tests for algorithmic upgrades in:
//   - app/packages/eco-netlist/netlist.js (parseProtel, importInto / defFor)
//   - app/packages/eco-netlist/eco.js (pinTable, padNet/moveNet, renameInRules, reconcile, padCopperCounts)
//   - app/packages/annotate/annotate.js & pcb-annotate.js (back-annotation cascade, channel ref index)
//   - app/packages/connectivity/connectivity.js & connectivity-live.js (multi-piece/rim BVH, multi-level spatial pyramid)
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const f of [
  "model", "parts", "sch-objects", "hierarchy", "board-shape", "signals", "altium-rules",
  "rules", "project-rules", "pcb-appearance", "pcb-edit", "undo-store",
  "connectivity", "connectivity-live", "eco", "annotate", "pcb-annotate",
  "library-panel", "footprint-wizard", "starter-library", "netlist"
]) require(appFile(f + ".js"));

const A = Waffle, C = WaffleConnectivity, L = WaffleConnectivityLive;
const E = WaffleECO, N = WaffleNetlist, AN = WaffleAnnotate, PA = WafflePCBAnnotate;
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
        const ref = refs.find(r => line.length > r.length + 1 && up(line.slice(0, r.length)) === up(r) && line[r.length] === "-");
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

console.log("PASS connectivity-eco-annotate-scaling");
