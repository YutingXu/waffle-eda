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
  "drc-pours", "variants", "bom", "fab-outputs", "ipc356", "sha256", "panel", "output-jobs",
  "release-worker-modules", "source-file", "translator-table", "translator-registry",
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
    assert.equal(r.raw.slice(74, 80), "      ", "cols 75-80 blank");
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
    // Tented top SMD testpoint (S1)
    {id: "tp1", kind: "part", def: "def-tented-smd", ref: "TP1", value: "TP", x: 25, y: 10, angle: 0, layer: "Top",
      pinNets: {"1": "GND"}},
    // Tented bottom SMD testpoint (S2)
    {id: "tp2", kind: "part", def: "def-tented-smd", ref: "TP2", value: "TP", x: 28, y: 10, angle: 0, layer: "Bottom",
      pinNets: {"1": "GND"}},
    // Through via (Top-Bottom, untented via override)
    {id: "v1", kind: "via", x: 12, y: 12, diameter: 0.7, drill: 0.3, layer: "Multi", net: "GND", tent: {top: false, bottom: false}},
    // Blind via Top -> Inner 1 (untented top -> S2, A01, 307)
    {id: "v2", kind: "via", x: 14, y: 12, diameter: 0.5, drill: 0.2, net: LONG_NET_1, fromLayer: "Top", toLayer: "Inner 1", tent: {top: false}},
    // Blind via Inner 2 -> Bottom (untented bottom -> S1, A02, 307)
    {id: "v3", kind: "via", x: 16, y: 12, diameter: 0.5, drill: 0.2, net: LONG_NET_1, fromLayer: "Inner 2", toLayer: "Bottom", tent: {bottom: false}},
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

  // Vias: through (317 A00 S0), blind top (307 A01 S2), blind bottom (307 A02 S1), buried (307 A03 S3), back-drilled (317 A01 S2)
  const viaAt = xCam => find(r => r.isVia && Math.abs(r.x.mm - xCam) < 0.01);
  const vThrough = viaAt(2);   // x=12, origin=10 -> +2
  const vBlindT = viaAt(4);    // x=14 -> +4
  const vBlindB = viaAt(6);    // x=16 -> +6
  const vBuried = viaAt(8);    // x=18 -> +8
  const vBackdrill = viaAt(12);// x=22 -> +12

  assert.equal(vThrough.code, "317"); assert.equal(vThrough.access, "A00"); assert.equal(vThrough.mask, "S0"); assert.equal(vThrough.midpoint, true);
  assert.equal(vBlindT.code, "307"); assert.equal(vBlindT.access, "A01"); assert.equal(vBlindT.mask, "S2"); assert.equal(vBlindT.drill.raw, 200);
  assert.equal(vBlindB.code, "307"); assert.equal(vBlindB.access, "A02"); assert.equal(vBlindB.mask, "S1"); assert.equal(vBlindB.drill.raw, 200);
  assert.equal(vBuried.code, "307"); assert.equal(vBuried.access, "A03"); assert.equal(vBuried.mask, "S3");
  assert.equal(vBackdrill.code, "317"); assert.equal(vBackdrill.access, "A01"); assert.equal(vBackdrill.mask, "S2");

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

  // Release worker allowlist contains WaffleIPC356
  assert.ok(WaffleReleaseWorkerModules.some(([name, file]) => name === "WaffleIPC356" && file === "./ipc356.js"));
}

console.log("ipc356 tests: ok");
