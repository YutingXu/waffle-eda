"use strict";
// IPC-D-356 / IPC-D-356A bare-board test netlist export (app/packages/fab-outputs/ipc356.js):
// exact 80-column fixed-width format, THT/SMD/via/blind-buried/NPTH records,
// NNAME aliases for long/special net names, imperial & metric units, rotated
// components, solder mask access codes, validator negative cases, and
// FabOutputs / OutputJobs / ReleaseWorker / Translator integration.
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};

const {appFile} = require("../support/app-source-paths.cjs");
for (const m of [
  "model", "parts", "spatial", "net-intent", "signals", "altium-rules", "component-classes",
  "pcb-appearance", "pcb-draw", "pcb-pours", "zip", "vectorize", "pcb-text-rich", "pcb-text",
  "designator-place", "stackup", "impedance", "rules", "project-rules", "viastack",
  "board-shape", "board-shape-sources", "board-shape-editing", "rigid-flex", "polygon-pour",
  "drc-pours", "variants", "bom", "fab-outputs", "ipc356", "sha256", "board-edit", "panel", "output-jobs",
  "release", "source-file", "translator-table", "translator-registry",
  "translator-provenance", "translator-manufacturing", "translators"
]) require(appFile(m + ".js"));

const A = Waffle, F = WaffleFabOutputs, I = WaffleIPC356, J = WaffleOutputJobs, T = WaffleTranslators;
const date = new Date(Date.UTC(2026, 10, 18, 10, 30, 0));

function assertStrict80(text) {
  const chk = I.check(text);
  assert.deepEqual(chk.errors, [], "IPC-D-356 check errors:\n" + chk.errors.join("\n"));
  assert.equal(chk.ok, true);
  for (const r of chk.parsed.records) {
    assert.equal(r.length, 80, "Record line " + r.line + " length must be 80");
    assert.equal(r.raw.slice(17, 20), "   ", "cols 18-20 blank");
    assert.equal(r.raw[71], " ", "col 72 blank");
    if (r.code === "307") assert.match(r.raw.slice(74, 80), /^L\d{2}L\d{2}$/, "307 cols 75-80 LxxLyy");
    else assert.equal(r.raw.slice(74, 80), "      ", "cols 75-80 blank");
  }
  return chk;
}

// ---- 1. Sample board: round-trip against Gerber and drill outputs ------------
{
  const project = WaffleParts.example();
  const doc = project.documents.find(d => d.kind === "pcb");
  const frozen = JSON.stringify(project);

  const rMm = I.build(project, doc, {date, units: "mm"});
  assert.equal(JSON.stringify(project), frozen, "export never modifies the design");
  assert.equal(rMm.name, "Sensor board.d356");
  assert.equal(rMm.units, "mm");
  assert.equal(rMm.format, "IPC-D-356A");
  assert.equal(I.build(project, doc, {date, units: "mm"}).content, rMm.content, "deterministic for a fixed date");

  const chkMm = assertStrict80(rMm.content);
  assert.equal(chkMm.parsed.parameters.unitCode, "1");
  assert.equal(chkMm.parsed.parameters.units, "mm");
  assert.equal(chkMm.parsed.parameters.code, "00");
  assert.equal(chkMm.parsed.parameters.job, "Sensor board");
  assert.equal(chkMm.parsed.eof, true);
  assert.match(rMm.content, /^P  UNITS CUST 1\r?$/m);
  assert.match(rMm.content, /^999\r?$/m);

  // Imperial mode (P  UNITS CUST 0, 0.0001 in)
  const rIn = I.build(project, doc, {date, units: "in"});
  assert.equal(rIn.units, "in");
  const chkIn = assertStrict80(rIn.content);
  assert.equal(chkIn.parsed.parameters.unitCode, "0");
  assert.equal(chkIn.parsed.parameters.units, "in");
  assert.match(rIn.content, /^P  UNITS CUST 0\r?$/m);
  assert.equal(chkIn.parsed.records.length, chkMm.parsed.records.length);

  // Metric and imperial records agree on every feature's position and net within quantization error.
  for (let i = 0; i < chkMm.parsed.records.length; i++) {
    const a = chkMm.parsed.records[i], b = chkIn.parsed.records[i];
    assert.equal(a.code, b.code);
    assert.equal(a.net, b.net);
    assert.equal(a.ref, b.ref);
    assert.equal(a.pin, b.pin);
    assert.equal(a.access, b.access);
    assert.equal(a.mask, b.mask);
    assert.ok(Math.abs(a.x.mm - b.x.mm) <= 0.002, "X agrees between mm and in: " + a.x.mm + " vs " + b.x.mm);
    assert.ok(Math.abs(a.y.mm - b.y.mm) <= 0.002, "Y agrees between mm and in: " + a.y.mm + " vs " + b.y.mm);
    if (a.drill) {
      assert.ok(b.drill);
      assert.equal(a.drill.plated, b.drill.plated);
      assert.ok(Math.abs(a.drill.mm - b.drill.mm) <= 0.002);
    }
  }

  // Cross-check against WaffleFabOutputs drills: every drill hit appears once as 317 or 367.
  const fab = F.build(project, doc, {date});
  const totalDrillHits = fab.files.filter(f => f.kind === "drill").reduce((s, f) => s + f.stats.hits, 0);
  const drilledRecs = chkMm.parsed.records.filter(r => r.code === "317" || r.code === "307" || r.code === "367");
  assert.equal(drilledRecs.length, totalDrillHits, "every drill hit maps to one drilled IPC-D-356 record");
  assert.ok(rMm.stats.smd > 0, "sample board has SMD pads");
  assert.ok(rMm.stats.vias > 0, "sample board has vias");
  assert.ok(rMm.stats.npth > 0, "sample board has NPTH mounting holes");

  // Default tentVias=true tents vias (S3); tentVias=false exposes both sides (S0).
  const viasTented = chkMm.parsed.records.filter(r => r.isVia);
  assert.ok(viasTented.length > 0 && viasTented.every(r => r.mask === "S3" && r.midpoint === true && r.access === "A00"));
  const untented = assertStrict80(I.build(project, doc, {date, tentVias: false}).content);
  const viasOpen = untented.parsed.records.filter(r => r.isVia);
  assert.ok(viasOpen.length === viasTented.length && viasOpen.every(r => r.mask === "S0"));
}

// ---- 2. Comprehensive synthetic multi-layer board ----------------------------
// Covers: THT pads, SMD top & bottom pads, rotated components, blind & buried
// vias, back-drilled vias, NPTH holes, mask S0/S1/S2/S3, long & special net
// names (>14 chars, spaces, "N/C", alias collision), negative coordinates.
{
  const p = A.project("IPC356 Full Test", []);
  const smdDef = {
    id: "def-smd", name: "R0603", prefix: "R",
    symbol: {pins: [{number: "1", name: "1", x: -5, y: 0}, {number: "2", name: "2", x: 5, y: 0}], shapes: []},
    footprint: {
      name: "0603",
      pads: [
        {number: "1", x: -0.8, y: 0, w: 0.9, h: 1.0, shape: "rect", drill: 0},
        {number: "2", x: 0.8, y: 0, w: 0.9, h: 1.0, shape: "rect", drill: 0}
      ],
      shapes: []
    }
  };
  const thtDef = {
    id: "def-tht", name: "HDR2", prefix: "J",
    symbol: {pins: [{number: "1", name: "1", x: -5, y: 0}, {number: "2", name: "2", x: 5, y: 0}], shapes: []},
    footprint: {
      name: "HDR_1x2",
      pads: [
        {number: "1", x: 0, y: 0, w: 1.8, h: 1.8, shape: "rect", layer: "Multi", drill: 1.0},
        {number: "2", x: 2.54, y: 0, w: 1.8, h: 1.8, shape: "round", layer: "Multi", drill: 1.0, tent: {top: true}},
        {number: "3", x: 5.08, y: 0, w: 1.8, h: 1.8, shape: "round", layer: "Multi", drill: 1.0, tent: {bottom: true}}
      ],
      shapes: []
    }
  };
  const maskSmdDef = {
    id: "def-tented-smd", name: "TP1", prefix: "TP",
    symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}], shapes: []},
    footprint: {
      name: "TP_MASK",
      pads: [
        {number: "1", x: 0, y: 0, w: 1.2, h: 0.6, shape: "rect", drill: 0, tent: {top: true, bottom: true}}
      ],
      shapes: []
    }
  };
  p.library.push(smdDef, thtDef, maskSmdDef);

  const pcb = p.documents.find(d => d.kind === "pcb");
  pcb.name = "FourLayerTest";
  pcb.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  pcb.origin = [10, 20]; // user origin inside board -> creates both + and - CAM coordinates!
  pcb.stackup = {version: 1, layers: WaffleStackup.preset("4").layers};

  const LONG_NET_1 = "SPI_MOSI_HIGH_SPEED_DIFF_P";
  const LONG_NET_2 = "POWER RAIL +3.3V";
  pcb.items.push(
    // Top SMD rotated 90° CW in model -> 270° CCW in CAM
    {id: "r1", kind: "part", def: "def-smd", ref: "R1", value: "10k", x: 15, y: 15, angle: 90, layer: "Top",
      pinNets: {"1": LONG_NET_1, "2": "NNAME0001"}},
    // Bottom SMD rotated 45° CW in model -> check bottom A02 access & rotation
    {id: "r2", kind: "part", def: "def-smd", ref: "R2", value: "4.7k", x: 5, y: 25, angle: 45, layer: "Bottom",
      pinNets: {"1": LONG_NET_2, "2": "N/C"}},
    // THT header with S0 (pin 1), S1 (pin 2, top tented), S2 (pin 3, bottom tented)
    {id: "j1", kind: "part", def: "def-tht", ref: "J1", value: "HDR", x: 20, y: 10, angle: 0, layer: "Top",
      pinNets: {"1": "GND", "2": LONG_NET_1, "3": ""}},
    // Tented top SMD testpoint (S1) — clear of J1 pin 3 at (25.08, 10)
    {id: "tp1", kind: "part", def: "def-tented-smd", ref: "TP1", value: "TP", x: 28, y: 14, angle: 0, layer: "Top",
      pinNets: {"1": "GND"}},
    // Tented bottom SMD testpoint (S2)
    {id: "tp2", kind: "part", def: "def-tented-smd", ref: "TP2", value: "TP", x: 28, y: 10, angle: 0, layer: "Bottom",
      pinNets: {"1": "GND"}},
    // Through via (Top-Bottom, untented via override)
    {id: "v1", kind: "via", x: 12, y: 12, diameter: 0.7, drill: 0.3, layer: "Multi", net: "GND", tent: {top: false, bottom: false}},
    // Blind via Top -> Inner 1 (untented top -> S0, A01, 307)
    {id: "v2", kind: "via", x: 14, y: 12, diameter: 0.5, drill: 0.2, net: LONG_NET_1, fromLayer: "Top", toLayer: "Inner 1", tent: {top: false}},
    // Blind via Inner 2 -> Bottom (untented bottom -> S0, A02, 307)
    {id: "v3", kind: "via", x: 16, y: 12, diameter: 0.5, drill: 0.2, net: LONG_NET_1, fromLayer: "Inner 2", toLayer: "Bottom", tent: {bottom: false}},
    // Tented blind via Top -> Inner 1 (tented top -> S1, A01, 307)
    {id: "v2t", kind: "via", x: 14, y: 16, diameter: 0.5, drill: 0.2, net: LONG_NET_1, fromLayer: "Top", toLayer: "Inner 1", tent: {top: true}},
    // Tented blind via Inner 2 -> Bottom (tented bottom -> S2, A02, 307)
    {id: "v3t", kind: "via", x: 16, y: 16, diameter: 0.5, drill: 0.2, net: LONG_NET_1, fromLayer: "Inner 2", toLayer: "Bottom", tent: {bottom: true}},
    // Buried via Inner 1 -> Inner 2 (A03, S3, 307)
    {id: "v4", kind: "via", x: 18, y: 12, diameter: 0.5, drill: 0.2, net: "GND", fromLayer: "Inner 1", toLayer: "Inner 2"},
    // Back-drilled through via from bottom to Inner 1 -> accessible Top only (A01)
    {id: "v5", kind: "via", x: 22, y: 12, diameter: 0.6, drill: 0.3, layer: "Multi", net: "CLK",
      tent: {top: false, bottom: false},
      backdrill: {from: "bottom", toLayer: "Inner 1", stubMax: 0.15, diameter: 0.5}},
    // Unplated mechanical mounting hole (NPTH -> 367, N/C, D3200U)
    {id: "mh1", kind: "pad", x: 3, y: 3, w: 3.2, h: 3.2, shape: "round", layer: "Multi", drill: 3.2, plated: false}
  );

  const res = I.build(p, pcb, {date, units: "mm", origin: "auto"});
  const chk = assertStrict80(res.content);
  const recs = chk.parsed.records;

  // Aliases: LONG_NET_1, LONG_NET_2, literal "N/C", and reserved "NNAME0001"
  // must all be aliased without colliding with existing "NNAME0001".
  assert.equal(Object.values(res.aliases).includes(LONG_NET_1), true, "long net aliased");
  assert.equal(Object.values(res.aliases).includes(LONG_NET_2), true, "spaced net aliased");
  assert.equal(Object.values(res.aliases).includes("N/C"), true, "literal 'N/C' net aliased");
  assert.equal(Object.values(res.aliases).includes("NNAME0001"), true, "reserved 'NNAME0001' net aliased");
  assert.equal(Object.hasOwn(res.aliases, "NNAME0001"), false, "generated aliases skip occupied 'NNAME0001'");
  assert.equal(res.stats.aliasedNets, 4);

  const find = pred => recs.find(pred);

  // R1 pin 1: Top SMD, rotated 90° CW in model -> R270 CCW in CAM, X=0.9mm, Y=1.0mm
  const r1p1 = find(r => r.ref === "R1" && r.pin === "1");
  assert.ok(r1p1);
  assert.equal(r1p1.code, "327");
  assert.equal(r1p1.access, "A01");
  assert.equal(r1p1.net, LONG_NET_1);
  assert.equal(r1p1.hasHyphen, true);
  assert.equal(r1p1.drill, null);
  assert.equal(r1p1.padX.raw, 900);
  assert.equal(r1p1.padY.raw, 1000);
  assert.equal(r1p1.rotation, 270);
  assert.equal(r1p1.mask, "S0");
  // R1 at (15, 15), origin (10, 20), angle 90 CW -> local (-0.8, 0) rotates to (0, -0.8) in Y-down -> world (15, 14.2) -> CAM (5, +5.8)
  assert.ok(Math.abs(r1p1.x.mm - 5) < 0.002);
  assert.ok(Math.abs(r1p1.y.mm - 5.8) < 0.002);

  // R1 pin 2: net literally named "NNAME0001" round-trips cleanly via declared alias
  const r1p2 = find(r => r.ref === "R1" && r.pin === "2");
  assert.equal(r1p2.net, "NNAME0001");
  assert.match(r1p2.netRaw, /^NNAME\d{4}$/);
  assert.notEqual(r1p2.netRaw, "NNAME0001");

  // R2 on Bottom (5, 25) -> relative to origin (10, 20): X is negative (-5 mm), Y is negative (-5 mm)
  const r2p1 = find(r => r.ref === "R2" && r.pin === "1");
  assert.ok(r2p1);
  assert.equal(r2p1.code, "327");
  assert.equal(r2p1.access, "A02");
  assert.equal(r2p1.net, LONG_NET_2);
  assert.ok(r2p1.x.mm < 0 && r2p1.y.mm < 0, "negative CAM coordinates preserved with '-' sign");
  assert.match(r2p1.raw.slice(41, 57), /^X-\d{6}Y-\d{6}$/);
  assert.equal(r2p1.mask, "S0");

  // R2 pin 2: real net literally named "N/C" resolved via alias, NOT treated as no-connect
  const r2p2 = find(r => r.ref === "R2" && r.pin === "2");
  assert.equal(r2p2.noConnect, false);
  assert.equal(r2p2.net, "N/C");
  assert.match(r2p2.netRaw, /^NNAME\d{4}$/);

  // THT header J1: pins 1 (S0), 2 (S1), 3 (S2, unconnected -> N/C)
  const j1p1 = find(r => r.ref === "J1" && r.pin === "1");
  const j1p2 = find(r => r.ref === "J1" && r.pin === "2");
  const j1p3 = find(r => r.ref === "J1" && r.pin === "3");
  assert.equal(j1p1.code, "317"); assert.equal(j1p1.access, "A00"); assert.equal(j1p1.mask, "S0");
  assert.equal(j1p1.drill.raw, 1000); assert.equal(j1p1.drill.plated, true);
  assert.equal(j1p1.padX.raw, 1800); assert.equal(j1p1.padY.raw, 1800);
  assert.equal(j1p2.code, "317"); assert.equal(j1p2.mask, "S1"); assert.equal(j1p2.net, LONG_NET_1);
  assert.equal(j1p3.code, "317"); assert.equal(j1p3.mask, "S2"); assert.equal(j1p3.noConnect, true); assert.equal(j1p3.net, null);

  // Tented SMD pads: Top -> S1, Bottom -> S2
  assert.equal(find(r => r.ref === "TP1").mask, "S1");
  assert.equal(find(r => r.ref === "TP2").mask, "S2");

  // Vias: through (317 A00 S0), blind top untented (307 A01 S0), blind bottom untented (307 A02 S0),
  // blind top tented (307 A01 S1), blind bottom tented (307 A02 S2), buried (307 A03 S3), back-drilled (317 A01 S0)
  const viaAt = (xCam, yCam = 8) => find(r => r.isVia && Math.abs(r.x.mm - xCam) < 0.01 && Math.abs(r.y.mm - yCam) < 0.01);
  const vThrough = viaAt(2);   // x=12, y=12, origin=(10,20) -> (+2, +8)
  const vBlindT = viaAt(4);    // x=14 -> (+4, +8)
  const vBlindB = viaAt(6);    // x=16 -> (+6, +8)
  const vBlindTT = viaAt(4, 4);// x=14, y=16 -> (+4, +4)
  const vBlindBT = viaAt(6, 4);// x=16, y=16 -> (+6, +4)
  const vBuried = viaAt(8);    // x=18 -> (+8, +8)
  const vBackdrill = viaAt(12);// x=22 -> (+12, +8)

  assert.equal(vThrough.code, "317"); assert.equal(vThrough.access, "A00"); assert.equal(vThrough.mask, "S0"); assert.equal(vThrough.midpoint, true);
  assert.equal(vBlindT.code, "307"); assert.equal(vBlindT.access, "A01"); assert.equal(vBlindT.mask, "S0"); assert.equal(vBlindT.drill.raw, 200);
  assert.equal(vBlindB.code, "307"); assert.equal(vBlindB.access, "A02"); assert.equal(vBlindB.mask, "S0"); assert.equal(vBlindB.drill.raw, 200);
  assert.equal(vBlindTT.code, "307"); assert.equal(vBlindTT.access, "A01"); assert.equal(vBlindTT.mask, "S1");
  assert.equal(vBlindBT.code, "307"); assert.equal(vBlindBT.access, "A02"); assert.equal(vBlindBT.mask, "S2");
  assert.equal(vBuried.code, "307"); assert.equal(vBuried.access, "A03"); assert.equal(vBuried.mask, "S3");
  assert.equal(vBackdrill.code, "317"); assert.equal(vBackdrill.access, "A01"); assert.equal(vBackdrill.mask, "S0");

  // NPTH mounting hole: 367, N/C, D3200U, A00, blank ref & pin
  const npth = find(r => r.code === "367");
  assert.ok(npth);
  assert.equal(npth.noConnect, true);
  assert.equal(npth.ref, "");
  assert.equal(npth.pin, "");
  assert.equal(npth.hasHyphen, false);
  assert.equal(npth.drill.raw, 3200);
  assert.equal(npth.drill.plated, false);
  assert.equal(npth.access, "A00");

  // Option flags: includeUnplated=false and includeBuriedVias=false
  const filtered = assertStrict80(I.build(p, pcb, {date, includeUnplated: false, includeBuriedVias: false}).content);
  assert.equal(filtered.counts.r367, 0);
  assert.equal(filtered.parsed.records.some(r => r.access === "A03"), false);

  // Oversized hole (> 9.999 mm in metric) clamps gracefully with warning; imperial needs no clamp.
  pcb.items.push({id: "mh-big", kind: "pad", x: 35, y: 25, w: 12, h: 12, shape: "round", layer: "Multi", drill: 12, plated: false});
  const bigMm = I.build(p, pcb, {date, units: "mm"});
  assertStrict80(bigMm.content);
  assert.ok(bigMm.warnings.some(w => /clamped to 9999/.test(w)));
  const bigIn = I.build(p, pcb, {date, units: "in"});
  assertStrict80(bigIn.content);
  assert.ok(!bigIn.warnings.some(w => /clamped to 9999/.test(w)));
}

// ---- 3. Validator catches malformed IPC-D-356 files --------------------------
{
  const project = WaffleParts.example(), doc = project.documents.find(d => d.kind === "pcb");
  const valid = I.build(project, doc, {date}).content;

  assert.equal(I.check("").ok, false);
  assert.equal(I.check(valid.replace(/^P  JOB .*\r?\n/m, "")).ok, false, "missing P JOB");
  assert.equal(I.check(valid.replace(/^P  CODE 00\r?\n/m, "")).ok, false, "missing P CODE 00");
  assert.equal(I.check(valid.replace(/^P  UNITS CUST 1\r?\n/m, "")).ok, false, "missing P UNITS");
  assert.equal(I.check(valid.replace(/^999\r?\n/m, "")).ok, false, "missing 999");
  assert.equal(I.check(valid + "C  trailing\r\n").ok, false, "content after 999");
  assert.equal(I.check(valid.replace(/^(327.{77})$/m, "$1 ")).ok, false, "81-char record rejected");
  assert.equal(I.check(valid.replace(/^(327.{76}).$/m, "$1")).ok, false, "79-char record rejected");
  assert.equal(I.check(valid.replace(/ S0      /m, " S9      ")).ok, false, "invalid mask code S9");
  assert.equal(I.check(valid.replace(/^327(.{35})A01/m, "327$1A00")).ok, false, "SMD with A00 rejected");
  assert.equal(I.check(valid.replace(/^367(.{34})U/m, "367$1P")).ok, false, "plated 367 rejected");
  assert.equal(I.check(valid.replace(/^327.{14}/m, "327NNAME9999     ")).ok, false, "undeclared NNAME rejected");
  assert.equal(I.check(valid.replace("Board:", "Board\u00e9:")).ok, false, "non-ASCII rejected");
}

// ---- 4. Integration: FabOutputs, OutputJobs, Translator, ReleaseWorker -------
{
  const project = WaffleParts.example(), doc = project.documents.find(d => d.kind === "pcb");

  // FabOutputs: off by default, opt-in via {ipc356: true}
  const fabDefault = F.build(project, doc, {date});
  assert.equal(fabDefault.files.some(f => f.kind === "ipc356"), false);

  const fabWith = F.build(project, doc, {date, ipc356: true});
  const d356File = fabWith.files.find(f => f.kind === "ipc356");
  assert.ok(d356File);
  assert.equal(d356File.name, "Sensor board.d356");
  assertStrict80(d356File.content);
  assert.match(fabWith.files.find(f => f.kind === "readme").content, /Test netlist: IPC-D-356A/);

  // OutputJobs: first-class fabrication kind
  assert.ok(J.KINDS.ipc356, "ipc356 registered in OutputJobs.KINDS");
  assert.ok(J.GROUPS.find(g => g.id === "fabrication").kinds.includes("ipc356"));
  const job = {
    name: "Bare Board Test",
    folder: "test-{rev}",
    outputs: [
      {kind: "ipc356", options: {units: "in", origin: "outline"}},
      {kind: "readme"}
    ]
  };
  const jobRun = J.run(project, job, {date, revision: "A1"});
  assert.equal(jobRun.report.ok, true, JSON.stringify(jobRun.report.outputs));
  const outEntry = jobRun.files.find(f => f.name.endsWith(".d356"));
  assert.ok(outEntry, "Output job emitted .d356 file");
  assert.equal(outEntry.name, "test-A1/Test/Sensor-interface.d356");
  const outText = typeof outEntry.data === "string" ? outEntry.data : new TextDecoder().decode(outEntry.data);
  const outChk = assertStrict80(outText);
  assert.equal(outChk.parsed.parameters.units, "in");
  assert.match(jobRun.report.outputs[0].summary, /test points.*nets.*format check passed/);

  // Manufacturing translator: direct "ipc356" and "fabrication" with ipc356=true
  const tr = T.export("ipc356", project, {documentId: doc.id, date: date.toISOString(), units: "mm"});
  assert.equal(tr.files.length, 1);
  assert.equal(tr.files[0].name, "Sensor board.d356");
  assertStrict80(tr.files[0].text);
  assert.equal(tr.details.check.ok, true);

  const trFab = T.export("fabrication", project, {documentId: doc.id, date: date.toISOString(), ipc356: true, include: ["ipc356"]});
  assert.equal(trFab.files.length, 1);
  assert.match(trFab.files[0].name, /\.d356$/);
  assertStrict80(trFab.files[0].text);
}

// ---- 5. Panelized boards: per-instance net scoping, SMD/THT refs, mirrored backdrill ----
{
  const p = A.project("PanelIPC356", []);
  p.library.push(
    {
      id: "def-r", name: "R0603", prefix: "R",
      symbol: {pins: [{number: "1", name: "1", x: -5, y: 0}, {number: "2", name: "2", x: 5, y: 0}], shapes: []},
      footprint: {
        name: "0603",
        pads: [
          {number: "1", x: -0.8, y: 0, w: 0.9, h: 1.0, shape: "rect", drill: 0},
          {number: "2", x: 0.8, y: 0, w: 0.9, h: 1.0, shape: "rect", drill: 0}
        ],
        shapes: []
      }
    },
    {
      id: "def-j", name: "J1", prefix: "J",
      symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}], shapes: []},
      footprint: {
        name: "HDR1",
        pads: [{number: "1", x: 0, y: 0, w: 1.8, h: 1.8, shape: "rect", layer: "Multi", drill: 1.0}],
        shapes: []
      }
    }
  );
  const pcb = p.documents.find(d => d.kind === "pcb");
  pcb.name = "SubBoard";
  pcb.outline = [[0, 0], [20, 0], [20, 15], [0, 15]];
  pcb.stackup = {version: 1, layers: WaffleStackup.preset("4").layers};
  pcb.items.push(
    {id: "r1", kind: "part", def: "def-r", ref: "R1", value: "10k", x: 6, y: 6, angle: 0, layer: "Top", pinNets: {"1": "VCC", "2": "GND"}},
    {id: "j1", kind: "part", def: "def-j", ref: "J1", value: "HDR", x: 14, y: 8, angle: 0, layer: "Top", pinNets: {"1": "GND"}},
    {id: "vbd", kind: "via", x: 10, y: 10, diameter: 0.6, drill: 0.3, layer: "Multi", net: "CLK_VERY_LONG_SIGNAL",
      tent: {top: false, bottom: false},
      backdrill: {from: "bottom", toLayer: "Inner 1", stubMax: 0.15, diameter: 0.5}}
  );
  const panelDoc = WafflePanel.create(p, {
    name: "Panel2x1",
    rows: 1, cols: 2,
    cells: {
      "0,0": {board: pcb.id, rotation: 0, mirror: false},
      "0,1": {board: pcb.id, rotation: 0, mirror: true}
    }
  });
  p.documents.push(panelDoc);

  const pm = WafflePanel.analyse(p, panelDoc.id);
  const res = I.build(p, pm.doc, {date, model: pm});
  const chk = assertStrict80(res.content);
  const recs = chk.parsed.records;

  // Nets are scoped per board instance (B1_*, B2_*), never shorted across instances.
  const nets = new Set(recs.filter(r => !r.noConnect && r.net).map(r => r.net));
  assert.ok(nets.has("B1_GND") && nets.has("B2_GND"), "GND isolated per panel instance");
  assert.ok(nets.has("B1_VCC") && nets.has("B2_VCC"), "VCC isolated per panel instance");
  assert.ok(nets.has("B1_CLK_VERY_LONG_SIGNAL") && nets.has("B2_CLK_VERY_LONG_SIGNAL"), "long panel net aliased per instance");
  assert.equal(nets.has("GND"), false, "unscoped GND must not appear on panel");

  // SMD and THT refs are consistently suffixed _1 and _2, with accurate pad dimensions and component count.
  const r1_1 = recs.find(r => r.ref === "R1_1" && r.pin === "1");
  const r1_2 = recs.find(r => r.ref === "R1_2" && r.pin === "1");
  const j1_1 = recs.find(r => r.ref === "J1_1" && r.pin === "1");
  const j1_2 = recs.find(r => r.ref === "J1_2" && r.pin === "1");
  assert.ok(r1_1 && r1_2 && j1_1 && j1_2, "all suffixed panel component pads present");
  assert.equal(r1_1.access, "A01");
  assert.equal(r1_2.access, "A02", "mirrored panel instance flips Top SMD to Bottom A02");
  assert.equal(j1_1.padX.raw, 1800, "THT pad flash matched for panel instance 1");
  assert.equal(j1_2.padX.raw, 1800, "THT pad flash matched for panel instance 2");
  assert.equal(res.stats.components, 4, "2 instances x 2 components = 4 distinct panel components");

  // A bare-board test has no use for the V-score lines, which the other formats of the same panel tell about.
  const scored = WafflePanel.create(p, {name: "Scored", board: pcb.id, rows: 1, cols: 2, separation: "vscore"});
  p.documents.push(scored);
  const vm = WafflePanel.analyse(p, scored.id), vscore = list => list.filter(w => /V-score/.test(w)).length;
  assert.equal(vscore(F.warnings(vm)), 1);
  assert.equal(vscore(I.build(p, vm.doc, {date, model: vm}).warnings), 0);

  // Mirrored backdrill flips from bottom-backdrilled (A01) to top-backdrilled (A02)!
  const bd1 = recs.find(r => r.isVia && r.net === "B1_CLK_VERY_LONG_SIGNAL");
  const bd2 = recs.find(r => r.isVia && r.net === "B2_CLK_VERY_LONG_SIGNAL");
  assert.ok(bd1 && bd2);
  assert.equal(bd1.access, "A01", "non-mirrored bottom-backdrilled via accessible on Top (A01)");
  assert.equal(bd2.access, "A02", "mirrored bottom-backdrilled via flips to top-backdrilled -> accessible on Bottom (A02)");
}

// ---- 6. P NNAME 80-col limit, collision disambiguation, space-preserving parse & check ----
{
  const p = A.project("AliasLimits", []);
  p.library.push({
    id: "def-2p", name: "R0603", prefix: "R",
    symbol: {pins: [{number: "1", name: "1", x: -5, y: 0}, {number: "2", name: "2", x: 5, y: 0}], shapes: []},
    footprint: {
      name: "0603",
      pads: [
        {number: "1", x: -1, y: 0, w: 0.9, h: 1.0, shape: "rect", drill: 0},
        {number: "2", x: 1, y: 0, w: 0.9, h: 1.0, shape: "rect", drill: 0}
      ],
      shapes: []
    }
  });
  const pcb = p.documents.find(d => d.kind === "pcb");
  pcb.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  const PREFIX70 = "BUS_CHANNEL_DIFFERENTIAL_SERDES_LANE_EXTENDED_SIGNAL_NAME_PREFIX_01234";
  const ULTRA_A = PREFIX70 + "_ALPHA_POS";
  const ULTRA_B = PREFIX70 + "_BETA_NEG";
  const SPACED = "  LEAD_AND_TRAIL  ";
  pcb.items.push(
    {id: "r1", kind: "part", def: "def-2p", ref: "R1", value: "0", x: 10, y: 10, angle: 0, layer: "Top",
      pinNets: {"1": ULTRA_A, "2": ULTRA_B}},
    {id: "r2", kind: "part", def: "def-2p", ref: "R2", value: "0", x: 20, y: 10, angle: 0, layer: "Top",
      pinNets: {"1": SPACED, "2": "GND"}}
  );

  const res = I.build(p, pcb, {date});
  const chk = assertStrict80(res.content);
  for (const line of res.content.split(/\r?\n/).filter(Boolean)) {
    assert.ok(line.length <= 80, "every IPC-D-356 line must be <= 80 columns, got " + line.length + ": " + line);
  }
  const r1p1 = chk.parsed.records.find(r => r.ref === "R1" && r.pin === "1");
  const r1p2 = chk.parsed.records.find(r => r.ref === "R1" && r.pin === "2");
  const r2p1 = chk.parsed.records.find(r => r.ref === "R2" && r.pin === "1");
  assert.notEqual(r1p1.netRaw, r1p2.netRaw, "truncated long nets keep distinct NNAME tokens");
  assert.notEqual(r1p1.net, r1p2.net, "truncated long nets are disambiguated and never short together");
  assert.ok(res.warnings.some(w => /80-column IPC-D-356A P NNAME limit/.test(w)), "truncation warning emitted");
  assert.equal(r2p1.net, SPACED, "leading and trailing spaces in NNAME alias round-trip verbatim");

  // A name IPC-D-356A cannot hold is written with "?" and says so (an EAGLE board names a net "D17_B_ToBUSù").
  pcb.items.find(i => i.ref === "R2").pinNets["2"] = "BUSù";
  pcb.items.find(i => i.ref === "R2").ref = "R2µ";
  const accented = I.build(p, pcb, {date});
  assert.equal(assertStrict80(accented.content).parsed.records.find(r => r.ref === "R2?" && r.pin === "2").net, "BUS?");
  assert.ok(accented.warnings.includes("Net name \"BUSù\" is not printable ASCII and was written as \"BUS?\"."), "net name change is reported");
  assert.ok(accented.warnings.includes("Reference designator \"R2µ\" is not printable ASCII and was written as \"R2?\"."), "reference change is reported");

  // check() rejects C and P lines > 80 chars, and accepts space-signed positive coordinates.
  assert.equal(I.check("C  " + "X".repeat(78) + "\r\n" + res.content).ok, false, ">80-col C record rejected");
  assert.equal(I.check(res.content.replace(/^P  JOB .*/m, "P  JOB " + "J".repeat(74))).ok, false, ">80-col P record rejected");

  const spaceSigned = res.content.replace(/X\+(\d{6})Y\+(\d{6})/g, "X $1Y $2");
  const chkSpace = I.check(spaceSigned);
  assert.deepEqual(chkSpace.errors, [], "space-signed positive coordinates accepted by check()");
  assert.equal(chkSpace.parsed.records.length, chk.parsed.records.length);
  for (let i = 0; i < chk.parsed.records.length; i++) {
    assert.equal(chkSpace.parsed.records[i].x.raw, chk.parsed.records[i].x.raw);
    assert.equal(chkSpace.parsed.records[i].y.raw, chk.parsed.records[i].y.raw);
  }
}

// ---- 7. NPTH with copper lands, stacked microvias, offset padStack, non-flash mask, slots ----
{
  const p = A.project("ComplexGeometry", []);
  p.library.push(
    {
      id: "def-offset-tht", name: "OFF1", prefix: "U",
      symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}], shapes: []},
      footprint: {
        name: "OFF1",
        pads: [{
          number: "1", x: 0, y: 0, w: 2.0, h: 1.6, shape: "rect", layer: "Multi", drill: 1.0,
          stackMode: "custom",
          padStack: {
            Top: {w: 2.4, h: 1.6, shape: "rect", x: 0.5, y: 0},
            Bottom: {w: 2.0, h: 1.6, shape: "rect", x: -0.4, y: 0}
          }
        }],
        shapes: []
      }
    },
    {
      id: "def-tented", name: "TP", prefix: "TP",
      symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}], shapes: []},
      footprint: {
        name: "TP",
        pads: [{number: "1", x: 0, y: 0, w: 1.2, h: 1.2, shape: "rect", drill: 0, tent: {top: true}}],
        shapes: []
      }
    },
    {
      id: "def-via-part", name: "VIAPART", prefix: "VIA",
      symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}], shapes: []},
      footprint: {
        name: "VIAPART",
        pads: [{number: "1", x: 0, y: 0, w: 1.0, h: 1.0, shape: "rect", drill: 0}],
        shapes: []
      }
    }
  );
  const pcb = p.documents.find(d => d.kind === "pcb");
  pcb.outline = [[0, 0], [50, 0], [50, 40], [0, 40]];
  pcb.stackup = {version: 1, layers: WaffleStackup.preset("4").layers};
  pcb.items.push(
    // NPTH mounting hole WITH copper lands on both Top & Bottom connected to GND
    {id: "npth-both", kind: "pad", x: 6, y: 6, w: 4.5, h: 4.5, shape: "round", layer: "Multi", drill: 2.0, plated: false, net: "GND"},
    // NPTH hole WITH copper land on Top only connected to SHIELD
    {id: "npth-top", kind: "pad", x: 14, y: 6, w: 4.0, h: 4.0, shape: "round", layer: "Top", drill: 2.0, plated: false, net: "SHIELD"},
    // Stacked microvias at the exact same (x=22, y=10) with distinct pad sizes & spans
    {id: "mv1", kind: "via", x: 22, y: 10, diameter: 0.45, drill: 0.15, net: "SIG", fromLayer: "Top", toLayer: "Inner 1", microvia: true, tent: {top: false}},
    {id: "mv2", kind: "via", x: 22, y: 10, diameter: 0.65, drill: 0.20, net: "SIG", fromLayer: "Inner 1", toLayer: "Inner 2", microvia: true},
    {id: "mv3", kind: "via", x: 22, y: 10, diameter: 0.50, drill: 0.15, net: "SIG", fromLayer: "Inner 2", toLayer: "Bottom", microvia: true, tent: {bottom: true}},
    // Offset padStack THT component pad
    {id: "u1", kind: "part", def: "def-offset-tht", ref: "U1", value: "OFF", x: 30, y: 10, angle: 0, layer: "Top", pinNets: {"1": "NET_OFF"}},
    // Tented SMD pad uncovered by a non-flash Top mask polygon region
    {id: "tp-open", kind: "part", def: "def-tented", ref: "TP1", value: "TP", x: 38, y: 10, angle: 0, layer: "Top", pinNets: {"1": "GND"}},
    {id: "mask-win", kind: "graphic", layer: "Top mask", fill: true, closed: true, width: 0,
      points: [[36, 8], [40, 8], [40, 12], [36, 12]]},
    // Slotted plated THT pad (horizontal) & slotted unplated mechanical hole (vertical)
    {id: "slot-pth", kind: "pad", x: 10, y: 24, w: 3.8, h: 2.0, shape: "obround", layer: "Multi", drill: 1.0, slotLength: 3.0, slotAngle: 0, plated: true, net: "GND"},
    {id: "slot-npth", kind: "pad", x: 22, y: 24, w: 1.2, h: 1.2, shape: "round", layer: "Multi", drill: 1.2, slotLength: 4.0, slotAngle: 90, plated: false},
    // Component literally named "VIA" with pin 1 -> parse() must set isVia: false
    {id: "vp1", kind: "part", def: "def-via-part", ref: "VIA", value: "X", x: 35, y: 24, angle: 0, layer: "Top", pinNets: {"1": "GND"}},
    // Backdrilled via to verify plottedFeature reports skipped backdrill
    {id: "vbd-cb", kind: "via", x: 42, y: 24, diameter: 0.6, drill: 0.3, layer: "Multi", net: "CLK",
      tent: {top: false, bottom: false},
      backdrill: {from: "bottom", toLayer: "Inner 1", stubMax: 0.15, diameter: 0.5}}
  );

  const skippedBackdrills = [];
  const res = I.build(p, pcb, {
    date: date.toISOString(),
    plottedFeature(f, kept, layer) { if (f.backdrill && !kept) skippedBackdrills.push({f, layer}); }
  });
  // ISO date string matches Date object identically
  assert.equal(res.content, I.build(p, pcb, {date}).content, "ISO date string coerces identically to Date");
  assert.equal(skippedBackdrills.length, 1, "skipped backdrill reported to plottedFeature");
  assert.equal(skippedBackdrills[0].layer, "ipc356");

  const chk = assertStrict80(res.content);
  const recs = chk.parsed.records;

  // NPTH with copper on both sides: 367 is strictly N/C A00, plus separate 327 A01 & A02 on GND.
  const npthBoth367 = recs.find(r => r.code === "367" && Math.abs(r.x.mm - 6) < 0.01);
  const npthBothLands = recs.filter(r => r.code === "327" && Math.abs(r.x.mm - 6) < 0.01);
  assert.ok(npthBoth367);
  assert.equal(npthBoth367.noConnect, true, "367 must always be N/C");
  assert.equal(npthBoth367.access, "A00");
  assert.equal(npthBothLands.length, 2, "unplated hole with dual-side copper emits two 327 records");
  assert.deepEqual(npthBothLands.map(r => r.access).sort(), ["A01", "A02"]);
  assert.ok(npthBothLands.every(r => r.net === "GND" && r.padX.raw === 4500));

  // NPTH with copper on Top only: 367 N/C + single 327 A01 on SHIELD.
  const npthTop367 = recs.find(r => r.code === "367" && Math.abs(r.x.mm - 14) < 0.01);
  const npthTopLands = recs.filter(r => r.code === "327" && Math.abs(r.x.mm - 14) < 0.01);
  assert.ok(npthTop367 && npthTop367.noConnect);
  assert.equal(npthTopLands.length, 1, "top-only unplated copper pad emits only A01");
  assert.equal(npthTopLands[0].access, "A01");
  assert.equal(npthTopLands[0].net, "SHIELD");

  // Stacked microvias at (22, 10 -> CAM x=22, y=30): distinct sizes, access, mask!
  const stacked = recs.filter(r => r.isVia && Math.abs(r.x.mm - 22) < 0.01 && Math.abs(r.y.mm - 30) < 0.01);
  assert.equal(stacked.length, 3, "all 3 stacked microvias emitted");
  const mvTop = stacked.find(r => r.access === "A01");
  const mvMid = stacked.find(r => r.access === "A03");
  const mvBot = stacked.find(r => r.access === "A02");
  assert.equal(mvTop.padX.raw, 450); assert.equal(mvTop.mask, "S0");
  assert.equal(mvMid.padX.raw, 650); assert.equal(mvMid.mask, "S3");
  assert.equal(mvBot.padX.raw, 500); assert.equal(mvBot.mask, "S2");

  // Offset padStack THT pad: single 317 with matched Top copper dims (2.4 x 1.6), S0 mask, no duplicate 327.
  const u1Recs = recs.filter(r => r.ref === "U1" && r.pin === "1");
  assert.equal(u1Recs.length, 1, "offset padStack THT pad emits one 317 and no duplicate 327");
  assert.equal(u1Recs[0].code, "317");
  assert.equal(u1Recs[0].padX.raw, 2400);
  assert.equal(u1Recs[0].padY.raw, 1600);
  assert.equal(u1Recs[0].mask, "S0");

  // Non-flash Top mask polygon opens tented TP1 -> S0!
  const tpOpen = recs.find(r => r.ref === "TP1" && r.pin === "1");
  assert.ok(tpOpen);
  assert.equal(tpOpen.mask, "S0", "non-flash mask region exposes tented pad");

  // Slotted holes: extents populated & warning emitted!
  const slotNpth = recs.find(r => r.code === "367" && Math.abs(r.x.mm - 22) < 0.01);
  assert.ok(slotNpth);
  assert.equal(slotNpth.drill.raw, 1200);
  assert.equal(slotNpth.padX.raw, 4000, "vertical NPTH slot length = 4.0 mm");
  assert.equal(slotNpth.padY.raw, 1200, "vertical NPTH slot width = 1.2 mm");
  assert.equal(slotNpth.rotation, 90, "vertical NPTH slot angle = 90 deg");
  assert.ok(res.warnings.some(w => /slotted hole/i.test(w)), "slotted hole warning emitted");

  // Component ref literally "VIA" with pin "1" has isVia: false
  const viaPartRec = recs.find(r => r.ref === "VIA" && r.pin === "1");
  assert.ok(viaPartRec);
  assert.equal(viaPartRec.isVia, false, "component named VIA with pin is not a via");
}

// ---- 7b. Regression test: non-flash mask arc containment uses degrees & Y-up (Pass-2 #4) ----
{
  const p = A.project("MaskArcTest", []);
  p.library.push({
    id: "def-tp-tented", name: "TP", prefix: "TP",
    symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}], shapes: []},
    footprint: {
      name: "TP",
      pads: [{number: "1", x: 0, y: 0, w: 0.4, h: 0.4, shape: "round", drill: 0, tent: {top: true}}],
      shapes: []
    }
  });
  const pcb = p.documents.find(d => d.kind === "pcb");
  pcb.outline = [[0, 0], [40, 0], [40, 40], [0, 40]];
  const ccwArc = {kind: "arc", c: [20, 20], r: 5, start: 0, end: 90, ccw: true};
  const cwArc = {kind: "arc", c: [20, 20], r: 5, start: 270, end: 180, ccw: false};
  const ptOnCcw = A.arcPoint(ccwArc, 45);     // Y-up 45° -> (23.536, 16.464) ON ccwArc
  const ptMirrorY = A.arcPoint(ccwArc, -45);  // Y-up -45° -> (23.536, 23.536) NOT on ccwArc (Y-down trap!)
  const ptOffAng = A.arcPoint(ccwArc, 135);   // Y-up 135° -> (16.464, 16.464) NOT on either arc
  const ptOnCw = A.arcPoint(cwArc, 225);      // Y-up 225° -> (16.464, 23.536) ON cwArc
  pcb.items.push(
    {id: "tp1", kind: "part", def: "def-tp-tented", ref: "TP1", value: "TP", x: ptOnCcw[0], y: ptOnCcw[1], angle: 0, layer: "Top", pinNets: {"1": "N1"}},
    {id: "tp2", kind: "part", def: "def-tp-tented", ref: "TP2", value: "TP", x: ptMirrorY[0], y: ptMirrorY[1], angle: 0, layer: "Top", pinNets: {"1": "N2"}},
    {id: "tp3", kind: "part", def: "def-tp-tented", ref: "TP3", value: "TP", x: ptOffAng[0], y: ptOffAng[1], angle: 0, layer: "Top", pinNets: {"1": "N3"}},
    {id: "tp4", kind: "part", def: "def-tp-tented", ref: "TP4", value: "TP", x: ptOnCw[0], y: ptOnCw[1], angle: 0, layer: "Top", pinNets: {"1": "N4"}},
    {id: "ma1", kind: "graphic", layer: "Top mask", width: 1.2, arc: ccwArc, points: A.arcProjection(ccwArc)},
    {id: "ma2", kind: "graphic", layer: "Top mask", width: 1.2, arc: cwArc, points: A.arcProjection(cwArc)}
  );

  // Confirm fab-outputs actually emitted arc strokes on Top mask
  const m = F.analyse(p, pcb, {pourFill: "stored", pourCheck: false});
  const maskArcs = (m.layers.get("Top mask") || []).filter(f => f.t === "stroke" && f.arc);
  assert.equal(maskArcs.length, 2, "Top mask contains both arc strokes");

  const res = I.build(p, pcb, {date});
  const recs = assertStrict80(res.content).parsed.records;
  assert.equal(recs.find(r => r.ref === "TP1").mask, "S0", "pad on 0..90° CCW Y-up mask arc is exposed");
  assert.equal(recs.find(r => r.ref === "TP2").mask, "S1", "pad at Y-mirrored -45° stays tented (no Y-down bug)");
  assert.equal(recs.find(r => r.ref === "TP3").mask, "S1", "pad outside arc angle span at 135° stays tented");
  assert.equal(recs.find(r => r.ref === "TP4").mask, "S0", "pad on 270..180° CW Y-up mask arc is exposed");
}

// ---- 8. Warning propagation, MCP include=["ipc356"], DNP/pour filtering, OutputJobs & Release ----
{
  const project = WaffleParts.example();
  const doc = project.documents.find(d => d.kind === "pcb");
  // Add an oversized NPTH hole and a DNP part to verify warning propagation & DNP filtering.
  const firstPart = doc.items.find(i => i.kind === "part");
  firstPart.dnp = true;
  doc.items.push({id: "mh-huge", kind: "pad", x: 18, y: 11, w: 12, h: 12, shape: "round", layer: "Multi", drill: 12, plated: false});

  // Direct IPC-D-356 filters out pick-and-place DNP note while keeping IPC-D-356 warnings.
  const direct = I.build(project, doc, {date});
  assert.ok(!direct.warnings.some(w => /pick and place/i.test(w)), "DNP pick-and-place note filtered out of IPC-D-356");
  assert.ok(direct.warnings.some(w => /clamped to 9999/.test(w)), "IPC-D-356 dimension clamp warning retained");

  // FabOutputs propagates IPC-D-356 warnings into package warnings & README.
  const fab = F.build(project, doc, {date, ipc356: true});
  assert.ok(fab.warnings.some(w => /clamped to 9999/.test(w)), "F.build() propagates IPC-D-356 warnings");
  assert.match(fab.files.find(f => f.kind === "readme").content, /clamped to 9999/, "fabrication README includes IPC-D-356 warnings");

  // Translator fabrication with include:["ipc356"] auto-enables ipc356 without explicit ipc356:true!
  const trAuto = T.export("fabrication", project, {documentId: doc.id, date: date.toISOString(), include: ["ipc356", "readme"]});
  assert.equal(trAuto.files.length, 2, "include:['ipc356','readme'] auto-enables ipc356");
  assert.ok(trAuto.files.some(f => f.name.endsWith(".d356")));
  assert.ok(trAuto.details.warnings.some(w => /clamped to 9999/.test(w)), "translator details.warnings includes IPC-D-356 warnings");
  assert.ok(trAuto.report.notes.some(w => /clamped to 9999/.test(w)), "translator report notes include IPC-D-356 warnings");
  assert.match(trAuto.files.find(f => f.name.endsWith("Readme.txt")).text, /clamped to 9999/);

  // Explicit ipc356:false still respected when include:["ipc356"] is passed.
  const trOff = T.export("fabrication", project, {documentId: doc.id, date: date.toISOString(), include: ["ipc356"], ipc356: false});
  assert.equal(trOff.files.length, 0, "explicit ipc356:false overrides include:['ipc356']");

  // OutputJobs exposes and forwards includeBuriedVias.
  assert.ok(J.KINDS.ipc356.fields.some(f => f[0] === "includeBuriedVias"), "OutputJobs KINDS.ipc356 exposes includeBuriedVias");
  const buriedProj = A.project("BuriedJob", []);
  const bdoc = buriedProj.documents.find(d => d.kind === "pcb");
  bdoc.outline = [[0, 0], [20, 0], [20, 20], [0, 20]];
  bdoc.stackup = {version: 1, layers: WaffleStackup.preset("4").layers};
  bdoc.items.push({id: "vb", kind: "via", x: 10, y: 10, diameter: 0.5, drill: 0.2, net: "GND", fromLayer: "Inner 1", toLayer: "Inner 2"});
  const jHide = J.run(buriedProj, {name: "T", outputs: [{kind: "ipc356", options: {includeBuriedVias: false}}]}, {date});
  const jText = typeof jHide.files[0].data === "string" ? jHide.files[0].data : new TextDecoder().decode(jHide.files[0].data);
  assert.equal(I.parse(jText).records.length, 0, "OutputJobs forwards includeBuriedVias: false");

  // Release normalizes fit-only assembly variants to null for ipc356 & exportAction surfaces warnings.
  (async () => {
    const vProj = WaffleParts.example();
    const lite = WaffleVariants.create(vProj, {name: "NoSensor"});
    const rPart = vProj.documents.find(d => d.kind === "schematic").items.find(i => i.kind === "part" && /^R/.test(i.ref));
    WaffleVariants.setParts(vProj, lite.id, [rPart.link || rPart.id], {fitted: false});
    const rel = WaffleRelease.releaseSync(vProj, {name: "Rel", outputs: [{kind: "ipc356"}]}, {date, variants: "all"});
    assert.equal(rel.packages.length, 2);
    const [pkgBase, pkgLite] = rel.packages.map(x => x.name);
    const fBase = rel.files.find(f => f.name.startsWith(pkgBase + "/") && f.name.endsWith(".d356"));
    const fLite = rel.files.find(f => f.name.startsWith(pkgLite + "/") && f.name.endsWith(".d356"));
    assert.ok(fBase && fLite);
    assert.deepEqual(fLite.data, fBase.data, "fit-only variant produces identical IPC-D-356 as base");

    // Verify direct I.build() does not trigger polygon-pour solves when called without options.model.
    let pourSolveCalls = 0;
    const savedPour = globalThis.WafflePolygonPour;
    if (savedPour) {
      globalThis.WafflePolygonPour = new Proxy(savedPour, {
        get(target, prop, recv) {
          if (prop === "pour" || prop === "fill") return (...args) => { pourSolveCalls++; return target[prop](...args); };
          return Reflect.get(target, prop, recv);
        }
      });
    }
    try {
      const noPourProj = WaffleParts.example();
      const noPourDoc = noPourProj.documents.find(d => d.kind === "pcb");
      I.build(noPourProj, noPourDoc, {date});
      assert.equal(pourSolveCalls, 0, "direct I.build() passes pourFill:'stored', pourCheck:false and never triggers pour solves");
    } finally {
      globalThis.WafflePolygonPour = savedPour;
    }

    // exportAction surfaces warnings via host.info()
    let registeredAction = null, infoMsg = "", exportedName = null;
    const savedClient = globalThis.WaffleTranslatorClient, savedLazy = globalThis.WaffleLazy;
    globalThis.WaffleTranslatorClient = undefined;
    globalThis.WaffleLazy = undefined;
    try {
      let active = project, selected = doc, revision = 1;
      I.attach({
        registerAction(name, fn) { if (name === "export-ipc356") registeredAction = fn; },
        project: () => active,
        doc: () => selected,
        revision: () => revision,
        exportFile: async (name) => { exportedName = name; return true; },
        info: msg => { infoMsg = msg; }
      });
      assert.ok(registeredAction);
      await registeredAction();
      assert.ok(exportedName && exportedName.endsWith(".d356"));
      assert.match(infoMsg, /warning.*clamped to 9999/, "exportAction info message surfaces warnings");

      let finish;
      globalThis.WaffleTranslatorClient = {export: () => new Promise(resolve => { finish = resolve; })};
      for (const change of ["none", "document", "revision", "same IDs"]) {
        active = project;
        selected = doc;
        exportedName = null;
        const pending = registeredAction();
        if (change === "document") selected = {...doc, id:"second-board"};
        if (change === "revision") revision++;
        if (change === "same IDs") { active = A.clone(project); selected = active.documents.find(d => d.id === doc.id); }
        finish({files:[{name:"first.d356", text:"netlist"}], details:{stats:{records:1, nets:1}}});
        await pending;
        assert.equal(exportedName, ["none", "document"].includes(change) ? "first.d356" : null, change);
        if (change === "revision") assert.equal(infoMsg, "The design changed. Export again.");
      }
    } finally {
      globalThis.WaffleTranslatorClient = savedClient;
      globalThis.WaffleLazy = savedLazy;
    }
    // Issue #917: tented via exposed by another component pad's mask opening,
    // non-rectangular pad mask shapes (octagon chamfer), and clear-polarity mask knockouts.
    {
      const p917 = A.project("Issue917", []);
      p917.library.push({
        id: "def-ep", name: "EP", prefix: "U",
        symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}], shapes: []},
        footprint: {name: "EP", pads: [{number: "1", x: 0, y: 0, w: 2.75, h: 2.75, shape: "rect", layer: "Top", drill: 0}], shapes: []}
      }, {
        id: "def-oct", name: "OCT", prefix: "U",
        symbol: {pins: [{number: "1", name: "1", x: 0, y: 0}], shapes: []},
        footprint: {name: "OCT", pads: [{number: "1", x: 0, y: 0, w: 4, h: 4, shape: "octagon", layer: "Top", drill: 0}], shapes: []}
      });
      const b917 = p917.documents.find(d => d.kind === "pcb");
      b917.outline = [[0, 0], [40, 0], [40, 20], [0, 20]];
      b917.items.push(
        {id: "u1", kind: "part", def: "def-ep", ref: "U1", value: "EP", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {"1": "GND"}},
        {id: "v-in", kind: "via", x: 9.39, y: 9.40, diameter: 0.6, drill: 0.3, layer: "Multi", net: "GND", tent: {top: true, bottom: true}},
        {id: "v-out", kind: "via", x: 20, y: 10, diameter: 0.6, drill: 0.3, layer: "Multi", net: "GND", tent: {top: true, bottom: true}},
        {id: "u2", kind: "part", def: "def-oct", ref: "U2", value: "OCT", x: 30, y: 10, angle: 0, layer: "Top", pinNets: {"1": "GND"}},
        {id: "v-chamfer", kind: "via", x: 31.8, y: 11.8, diameter: 0.4, drill: 0.2, layer: "Multi", net: "GND", tent: {top: true, bottom: true}},
        {id: "v-oct-in", kind: "via", x: 30, y: 11.5, diameter: 0.4, drill: 0.2, layer: "Multi", net: "GND", tent: {top: true, bottom: true}}
      );
      const run917 = () => assertStrict80(I.build(p917, b917, {date, units: "mm", origin: "absolute"}).content).parsed.records;
      const findVia = (recs, x, y) => recs.find(r => r.isVia && Math.abs(r.x.mm - x) < 0.01 && Math.abs(r.y.mm - (-y)) < 0.01);
      const recs1 = run917();
      assert.equal(findVia(recs1, 9.39, 9.40).mask, "S2", "tented via inside top SMD pad mask opening reports S2");
      assert.equal(findVia(recs1, 20, 10).mask, "S3", "tented via outside all mask openings reports S3");
      assert.equal(findVia(recs1, 31.8, 11.8).mask, "S3", "tented via outside octagon chamfer stays S3");
      assert.equal(findVia(recs1, 30, 11.5).mask, "S2", "tented via inside octagon opening reports S2");
      // Control: explicit 0.30 mm top mask opening centred on v-in leaves mask flag invariant (still S2).
      b917.items.push({id: "m-ctrl", kind: "pad", layer: "Top mask", x: 9.39, y: 9.40, w: 0.3, h: 0.3, shape: "circle"});
      assert.equal(findVia(run917(), 9.39, 9.40).mask, "S2", "redundant control mask opening gives identical S2");
      // Clear-polarity mask knockout on Top mask re-covers U1 and v-in.
      const m = WaffleFabOutputs.analyse(p917, b917, {pourFill: "stored", pourCheck: false});
      m.layers.get("Top mask").push({t: "region", polarity: "clear", points: [[7, 7], [13, 7], [13, 13], [7, 13]]});
      const recsClear = assertStrict80(I.build(p917, b917, {date, units: "mm", origin: "absolute", model: m}).content).parsed.records;
      assert.equal(findVia(recsClear, 9.39, 9.40).mask, "S3", "clear-polarity knockout re-covers via to S3");
      assert.equal(recsClear.find(r => r.ref === "U1" && r.pin === "1").mask, "S1", "clear-polarity knockout re-covers top pad to S1");
      // Curved f.contour and f.holeContours in maskIndex work without throwing and respect holes.
      const oSet = WaffleFabOutputs.settle({});
      const curved = WaffleFabOutputs.maskIndex(null, "Top mask", oSet, [{
        t: "region",
        contour: [{kind: "line", a: [0, 0], b: [10, 0]}, {kind: "arc", c: [10, 5], r: 5, start: 90, end: 270, ccw: false},
          {kind: "line", a: [10, 10], b: [0, 10]}, {kind: "line", a: [0, 10], b: [0, 0]}],
        holeContours: [[{kind: "line", a: [3, 3], b: [7, 3]}, {kind: "line", a: [7, 3], b: [7, 7]},
          {kind: "line", a: [7, 7], b: [3, 7]}, {kind: "line", a: [3, 7], b: [3, 3]}]]
      }]);
      assert.equal(curved.openAt(12, 5), true, "point inside curved f.contour arc lobe is open");
      assert.equal(curved.openAt(5, 5), false, "point inside f.holeContours cutout is covered");
      // Clear knockout over an off-center custom pad's polygon re-covers it even when f.at lies outside the knockout.
      const offCustom = WaffleFabOutputs.maskIndex(null, "Top mask", oSet, [
        {t: "flash", at: [10, 10], sourceId: 99, pad: WaffleFabOutputs.padGeom("custom", 2, 2, 0, {poly: [[2, -1], [4, -1], [4, 1], [2, 1]]})},
        {t: "region", polarity: "clear", points: [[11.5, 8.5], [14.5, 8.5], [14.5, 11.5], [11.5, 11.5]]}
      ]);
      assert.equal(offCustom.isOpen([[10, 10]], {sourceId: 99}), false, "clear knockout over off-center custom polygon is not bypassed by bySource");
      // Pour mask feature with a hole computes union bounds across all rings and honours even-odd holes.
      const pourMask = WaffleFabOutputs.maskIndex(null, "Top mask", oSet, [
        {t: "pour", rings: [[0, 0, 10, 0, 10, 10, 0, 10], [3, 3, 7, 3, 7, 7, 3, 7]]}
      ]);
      assert.equal(pourMask.openAt(1, 1), true, "point inside pour mask feature is open");
      assert.equal(pourMask.openAt(5, 5), false, "point inside pour mask hole is covered");
    }

    console.log("ipc356 tests: ok");
  })().catch(err => {
    console.error(err);
    process.exitCode = 1;
  });
}
