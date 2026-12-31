"use strict";
// Pass 2 systemic regression suite for Format 2 codec/values/model, 2D arc geometry,
// STEP tessellation/placement, and IDF coordinate boundary validation.
const H = require("../support/format2-test.cjs");
const {assert, eq, deq, ok, utf8, applySplices} = H;
const {F, M, V, U} = H.loadFormat2(
  "shared/geometry-graphics/geometry", "board-shape-core", "board-shape",
  "proposal", "mcad", "mcad-idf", "step-curves", "step-triangulation", "step-import"
);
require("../../mcp/folder-save.js");
const G = WaffleGeometry, S = WaffleBoardShape, P = WaffleProposal, Save = WaffleMCPFolderSave;

function roundTripProject(project) {
  const saved = M.fromEditor(project);
  const files = new Map(saved.files.map(f => [f.path, F.serialize(f.file)]));
  return {saved, files, reopened: M.projectOfFiles(files, saved.manifestPath)};
}

// ---------------------------------------------------------------------------
// 1. P0: User-keyed dictionary entries starting with 'x-' (pinNets, params,
//    parameters, schPaint.parameters, variant.parts/fitted, lengthTuning.targets)
//    must not resurrect on delete, lock out edits, or crash on float values.
// ---------------------------------------------------------------------------
{
  const def = {
    id: "d1", name: "R_0603", prefix: "R",
    parameters: {"x-mfg": "Acme", "x-temp": 85.5, normal: "ok"},
    symbol: {pins: [{number: "x-1", x: 0, y: 0}, {number: "A1", x: 2.54, y: 0}], shapes: []},
    footprint: {name: "R_0603", pads: [{number: "x-1", x: 0, y: 0, w: 1, h: 1, shape: "rect"}], shapes: []},
  };
  const proj = Waffle.project("XDictProj", [def]);
  proj.parameters = {"x-rev": "1", "x-scale": 1.5, keep: "yes"};
  proj.variants = [{id: "v1", name: "Var1", parts: {"x-u1": {fitted: false}}, fitted: {"x-u1": false}}];
  const sch = proj.documents[0];
  sch.parameters = {"x-note": "initial", "x-val": 3.25};
  sch.sheet = {size: "A4", params: {"x-sheet": "1", "x-margin": 2.5}};
  sch.items.push({
    id: "u1", kind: "part", def: "d1", ref: "R1", value: "10k", x: 10, y: 10, angle: 0,
    pinNets: {"x-1": "GND", A1: "VCC"},
    params: {"x-rev": "1", "x-offset": 2.5},
    parameters: {"x-grade": "auto", "x-ratio": 0.75},
    schPaint: {parameters: {"x-gain": {at: [1.27, 2.54], size: 1.8, angle: 90, text: "10dB"}}},
  });
  const pcb = Waffle.sheet("pcb", "Board");
  pcb.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  pcb.lengthTuning = {groups: [], targets: {"x-bus": 12.345}};
  pcb.items.push({
    id: "p1", kind: "part", def: "d1", ref: "R1", value: "10k", x: 5, y: 5, angle: 0, layer: "Top",
    pinNets: {"x-1": "GND", A1: "VCC"},
    params: {"x-rev": "1", "x-offset": 2.5},
  });
  proj.documents = [sch, pcb];

  const {saved, reopened} = roundTripProject(proj);
  const schFile = saved.files.find(f => f.file.header.kind === "schematic").file;
  const pcbFile = saved.files.find(f => f.file.header.kind === "pcb").file;
  const libFile = saved.files.find(f => f.file.header.kind === "library").file;

  // Float values inside x-* user dict keys are wrapped as $number; schPaint.parameters['x-gain'] uses integer nm/nDeg.
  deq(schFile.get("u1").params["x-offset"], {$number: "2.5"});
  deq(schFile.get("u1").schPaint.parameters["x-gain"].at, [1270000, 2540000]);
  eq(schFile.get("u1").schPaint.parameters["x-gain"].size, 1800000);
  eq(reopened.parameters["x-scale"], 1.5);
  eq(reopened.documents[0].sheet.params["x-margin"], 2.5);
  eq(reopened.documents[0].parameters["x-val"], 3.25);
  eq(reopened.library[0].parameters["x-temp"], 85.5);
  eq(reopened.documents[1].lengthTuning.targets["x-bus"], 12.345);
  deq(reopened.documents[0].items[0].schPaint.parameters["x-gain"], {at: [1.27, 2.54], size: 1.8, angle: 90, text: "10dB"});

  const makeSaved = () => ({
    root: saved.manifest,
    manifest: M.manifest(saved.manifest),
    version: "2.0",
    files: new Map(saved.files.map(f => [f.path, f.file])),
  });
  const applyPlan = (plan, baseFiles) => {
    const out = new Map([...baseFiles].map(([k, f]) => [k, F.serialize(f)]));
    for (const step of plan) {
      if (step.edits) out.set(step.path, utf8(applySplices(out.get(step.path), step.edits)));
      else if (step.text != null) out.set(step.path, utf8(step.text));
    }
    return M.projectOfFiles(out, saved.manifestPath);
  };

  // (a) Delete x-* keys across pinNets, params, parameters, project.parameters, sheet.params, library.parameters, targets.
  const delAfter = structuredClone(reopened);
  delete delAfter.parameters["x-rev"];
  delete delAfter.variants[0].parts["x-u1"];
  delete delAfter.variants[0].fitted["x-u1"];
  delete delAfter.documents[0].parameters["x-note"];
  delete delAfter.documents[0].sheet.params["x-sheet"];
  delete delAfter.documents[0].items[0].pinNets["x-1"];
  delete delAfter.documents[0].items[0].params["x-rev"];
  delete delAfter.documents[0].items[0].parameters["x-grade"];
  delete delAfter.documents[0].items[0].schPaint.parameters["x-gain"];
  delete delAfter.documents[1].items[0].pinNets["x-1"];
  delete delAfter.documents[1].items[0].params["x-rev"];
  delete delAfter.documents[1].lengthTuning.targets["x-bus"];
  delete delAfter.library[0].parameters["x-mfg"];

  const delPlan = Save.plan(makeSaved(), reopened, delAfter, saved.manifestPath, P.diff(reopened, delAfter));
  ok(delPlan.length >= 4, "deleting x-* user dictionary entries produces edits for manifest, sch, pcb, and lib");
  const afterDel = applyPlan(delPlan, new Map(saved.files.map(f => [f.path, f.file])));
  eq(Object.hasOwn(afterDel.parameters, "x-rev"), false, "project.parameters['x-rev'] deleted");
  eq(Object.hasOwn(afterDel.variants[0].parts, "x-u1"), false, "variant.parts['x-u1'] deleted");
  eq(Object.hasOwn(afterDel.variants[0].fitted, "x-u1"), false, "variant.fitted['x-u1'] deleted");
  eq(Object.hasOwn(afterDel.documents[0].parameters, "x-note"), false, "doc.parameters['x-note'] deleted");
  eq(Object.hasOwn(afterDel.documents[0].sheet.params, "x-sheet"), false, "sheet.params['x-sheet'] deleted");
  eq(Object.hasOwn(afterDel.documents[0].items[0].pinNets, "x-1"), false, "sch part pinNets['x-1'] deleted");
  eq(Object.hasOwn(afterDel.documents[0].items[0].params, "x-rev"), false, "sch part params['x-rev'] deleted");
  eq(Object.hasOwn(afterDel.documents[0].items[0].parameters, "x-grade"), false, "sch part parameters['x-grade'] deleted");
  eq(Object.hasOwn(afterDel.documents[0].items[0].schPaint.parameters, "x-gain"), false, "schPaint.parameters['x-gain'] deleted");
  eq(Object.hasOwn(afterDel.documents[1].items[0].pinNets, "x-1"), false, "pcb part pinNets['x-1'] deleted");
  eq(Object.hasOwn(afterDel.documents[1].items[0].params, "x-rev"), false, "pcb part params['x-rev'] deleted");
  eq(Object.hasOwn(afterDel.documents[1].lengthTuning.targets, "x-bus"), false, "lengthTuning.targets['x-bus'] deleted");
  eq(Object.hasOwn(afterDel.library[0].parameters, "x-mfg"), false, "lib.parameters['x-mfg'] deleted");

  // (b) Mutate x-* user dictionary entries (must not throw FormatError("read-only-format")).
  const mutAfter = structuredClone(reopened);
  mutAfter.parameters["x-rev"] = "2";
  mutAfter.documents[1].items[0].pinNets["x-1"] = "VCC";
  mutAfter.documents[1].items[0].params["x-rev"] = "2";
  mutAfter.documents[0].items[0].schPaint.parameters["x-gain"].size = 2.4;
  const mutPlan = Save.plan(makeSaved(), reopened, mutAfter, saved.manifestPath, P.diff(reopened, mutAfter));
  ok(mutPlan.length >= 3, "mutating x-* user dictionary entries produces edits");
  const afterMut = applyPlan(mutPlan, new Map(saved.files.map(f => [f.path, f.file])));
  eq(afterMut.parameters["x-rev"], "2");
  eq(afterMut.documents[1].items[0].pinNets["x-1"], "VCC");
  eq(afterMut.documents[1].items[0].params["x-rev"], "2");
  eq(afterMut.documents[0].items[0].schPaint.parameters["x-gain"].size, 2.4);

  // (c) Schema-level x-* extension slots on items/records remain protected (read-only).
  const rawPcb = utf8(new TextDecoder().decode(F.serialize(pcbFile)).replace('"id":"p1",', '"id":"p1","x-vendor":1.5,'));
  const extPcb = M.parse(rawPcb);
  const extDoc = M.document(extPcb);
  extDoc.items[0]["x-vendor"] = 2.5;
  assert.throws(
    () => M.documentEdits(extPcb, extDoc, {put: [extDoc.items[0]]}),
    e => e instanceof F.FormatError && e.code === "read-only-format",
    "schema-level x-* extension remains protected against edits"
  );
  // Also verify library edit on x-* parameter does not throw.
  const libNext = structuredClone(M.library(libFile));
  libNext.parameters["x-mfg"] = "Beta";
  const libDelta = F.applyDelta(libFile, M.libraryEdits(libFile, libNext));
  eq(M.library(libDelta.file).parameters["x-mfg"], "Beta");
}

// ---------------------------------------------------------------------------
// 2. P1: WaffleFormat2Values.nativeField covers all 8+ active geometry containers
//    and rejects raw JSON floats at parse time.
// ---------------------------------------------------------------------------
{
  const pcbH = '{"kind":"pcb","formatVersion":"2.0","id":"b1","requires":[]}\n';
  const schH = '{"kind":"schematic","formatVersion":"2.0","id":"sc1","requires":[]}\n';
  const libH = '{"kind":"library","formatVersion":"2.0","id":"l1","name":"L","requires":[]}\n';
  const projH = '{"kind":"project","formatVersion":"2.0","id":"pr1","name":"P"}\n';
  const badCases = [
    ["via.backdrill.diameter", pcbH + '{"kind":"via","id":"v1","at":[0,0],"diameter":600000,"drill":300000,"backdrill":{"from":"top","toLayer":"Inner 1","diameter":0.5}}\n'],
    ["via.backdrill.top.diameter", pcbH + '{"kind":"via","id":"v1","at":[0,0],"diameter":600000,"drill":300000,"backdrill":{"top":{"toLayer":"Inner 1","diameter":0.5}}}\n'],
    ["via.backdrill.bottom.diameter", pcbH + '{"kind":"via","id":"v1","at":[0,0],"diameter":600000,"drill":300000,"backdrill":{"bottom":{"toLayer":"Inner 2","diameter":0.5}}}\n'],
    ["viaTemplates.list.diameter", pcbH + '{"kind":"documentSettings","id":"s1","value":{"viaTemplates":{"list":[{"name":"T1","diameter":0.6,"drill":300000}]}}}\n'],
    ["viaTemplates.list.padStack.Top.diameter", pcbH + '{"kind":"documentSettings","id":"s1","value":{"viaTemplates":{"list":[{"name":"T1","diameter":600000,"padStack":{"Top":{"diameter":0.6}}}]}}}\n'],
    ["viaTemplates.list.backdrill.diameter", pcbH + '{"kind":"documentSettings","id":"s1","value":{"viaTemplates":{"list":[{"name":"T1","diameter":600000,"backdrill":{"diameter":0.5}}]}}}\n'],
    ["stackup.impedanceProfiles.layers.Top.width", pcbH + '{"kind":"documentSettings","id":"s1","value":{"stackup":{"impedanceProfiles":[{"name":"50R","layers":{"Top":{"width":0.15}}}]}}}\n'],
    ["stackup.impedanceProfiles.layers.x-layer.gap", pcbH + '{"kind":"documentSettings","id":"s1","value":{"stackup":{"impedanceProfiles":[{"name":"100D","layers":{"x-sig":{"gap":0.2}}}]}}}\n'],
    ["stackup.impedanceProfiles.layers.Top.field.width", pcbH + '{"kind":"documentSettings","id":"s1","value":{"stackup":{"impedanceProfiles":[{"name":"50R","layers":{"Top":{"field":{"width":0.15}}}}]}}}\n'],
    ["stackup.substacks.layers.thickness", pcbH + '{"kind":"documentSettings","id":"s1","value":{"stackup":{"substacks":[{"name":"Flex","layers":[{"type":"Dielectric","thickness":0.05}]}]}}}\n'],
    ["hdi.microvia.diameter", pcbH + '{"kind":"documentSettings","id":"s1","value":{"hdi":{"microvia":{"diameter":0.15,"drill":75000}}}}\n'],
    ["graphic.teardropStyle.length", pcbH + '{"kind":"graphic","id":"g1","points":[[0,0],[1000000,0]],"teardropStyle":{"style":"curved","length":100.5,"width":250000}}\n'],
    ["ruleSets.sets.rules.list.clearance", projH + '{"kind":"projectSetting","id":"ps1","key":"ruleSets","value":{"sets":[{"name":"Default","rules":{"list":[{"id":"r1","type":"clearance","clearance":0.15}]}}]}}\n'],
    ["library.footprints.bodyModels.offset", libH + '{"kind":"librarySettings","id":"s1","value":{"footprints":[{"name":"F","bodyModels":[{"id":"m1","offset":[1.5,0,0]}]}]}}\n'],
    ["schRestored.items.u1.paint.parameters.MPN.at", schH + '{"kind":"documentSettings","id":"s1","value":{"schRestored":{"items":{"u1":{"paint":{"parameters":{"MPN":{"at":[1.5,2.5]}}}}}}}}\n'],
    ["schRestored.items.x-u1.paint.parameters.x-gain.size", schH + '{"kind":"documentSettings","id":"s1","value":{"schRestored":{"items":{"x-u1":{"paint":{"parameters":{"x-gain":{"size":1.8}}}}}}}}\n'],
    ["schPaint.parameters.x-gain.at", schH + '{"kind":"part","id":"p1","at":[0,0],"schPaint":{"parameters":{"x-gain":{"at":[1.5,2.5]}}}}\n'],
    ["rooms.points", pcbH + '{"kind":"documentSettings","id":"s1","value":{"rooms":[{"id":"rm1","name":"R","points":[[1.5,2.5],[10000000,0],[10000000,10000000]]}]}}\n'],
  ];
  for (const [label, src] of badCases) {
    assert.throws(() => M.parse(utf8(src)), e => e instanceof F.FormatError && /exact safe integer/.test(e.message), "nativeField rejects raw float: " + label);
  }
  // Forward-compatible unknown future containers and schema-level x-* extensions still accept raw floats.
  const okFuture = pcbH + '{"kind":"documentSettings","id":"s1","value":{"grid":250000,"futureContainer":{"diameter":0.5},"x-vendor":{"thickness":0.05}}}\n';
  ok(M.parse(utf8(okFuture)).retainsSyntax, "unknown future container and x-* extension remain accepted");
}

// ---------------------------------------------------------------------------
// 3. P1: WaffleFormat2Model.fromEditor supports unfingerprinted and exact
//    residual modes with zero per-coordinate SHA-256 calls.
// ---------------------------------------------------------------------------
{
  const pcb = Waffle.sheet("pcb", "SubNmTracks");
  pcb.outline = [[0, 0], [100, 0], [100, 100], [0, 100]];
  for (let i = 0; i < 300; i++) {
    const x0 = i * 0.7777 + 1.0001234, y0 = (i % 50) * 0.3333 + 0.0004567;
    pcb.items.push({id: "t" + i, kind: "track", layer: "Top", net: "N1", width: 0.1500004, points: [[x0, y0], [x0 + 1.2345678, y0 + 0.5000003]]});
  }
  const proj = Waffle.project("PerfResiduals", []);
  proj.documents = [pcb];

  const origSha = WaffleSourceFile.sha256;
  let shaCalls = 0;
  WaffleSourceFile.sha256 = input => { shaCalls++; return origSha(input); };
  try {
    shaCalls = 0;
    const defConv = M.fromEditor(proj);
    const defaultCalls = shaCalls;
    ok(defaultCalls >= 1000 && defConv.residuals.length >= 1000, "default mode fingerprints residuals (" + defaultCalls + ")");
    ok(typeof defConv.residuals[0].fingerprint === "string" && defConv.residuals[0].fingerprint.length === 64);

    shaCalls = 0;
    const unfp = M.fromEditor(proj, {residuals: "unfingerprinted"});
    eq(shaCalls, 0, "residuals: 'unfingerprinted' invokes 0 SHA-256 calls");
    eq(unfp.residuals.length, defConv.residuals.length, "same residual count in unfingerprinted mode");
    eq(Object.hasOwn(unfp.residuals[0], "fingerprint"), false, "no fingerprint property allocated");
    eq(unfp.residuals[0].nativeValue, defConv.residuals[0].nativeValue);
    eq(unfp.residuals[0].numerator, defConv.residuals[0].numerator);

    shaCalls = 0;
    const writer = U.exactWriter();
    const exConv = M.fromEditor(proj, {exact: writer});
    eq(shaCalls, 0, "exact collector mode invokes 0 SHA-256 calls");
    eq(exConv.residuals.length, 0, "exact collector allocates 0 residual row objects");
    const block = writer.text();
    ok(typeof block === "string" && block.startsWith("x1:"), "exact collector produced valid exact block");
    const reader = U.exactReader(block);
    const t0Map = reader.item(pcb.id, "t0");
    ok(t0Map && t0Map.has("/width"), "exact block holds t0/width");
  } finally {
    WaffleSourceFile.sha256 = origSha;
  }
}

// ---------------------------------------------------------------------------
// 4. P3: KiCad 9 pad physical fields (dieLength, thermalBridgeWidth, thermalGap,
//    thermalBridgeAngle) serialize as Format 2 integer nm / nDeg, while legacy
//    $number wrappers continue decoding cleanly.
// ---------------------------------------------------------------------------
{
  const def = {
    id: "lib-k9", name: "BGA_Test", prefix: "U",
    symbol: {pins: [{number: "A1", x: 0, y: 0}], shapes: []},
    footprint: {
      name: "BGA_Test",
      pads: [{
        number: "A1", x: 0, y: 0, w: 0.4, h: 0.4, shape: "round", layer: "Top",
        dieLength: 12.345, thermalBridgeWidth: 0.35, thermalGap: 0.25, thermalBridgeAngle: 45.5,
      }],
      shapes: [],
    },
  };
  const proj = Waffle.project("KiCad9PadUnits", [def]);
  const {saved, reopened} = roundTripProject(proj);
  const libFile = saved.files.find(f => f.file.header.kind === "library").file;
  const padRow = [...libFile.records()].find(r => r.kind === "pad");
  eq(padRow.value.dieLength, 12345000, "dieLength stored as integer nm");
  eq(padRow.value.thermalBridgeWidth, 350000, "thermalBridgeWidth stored as integer nm");
  eq(padRow.value.thermalGap, 250000, "thermalGap stored as integer nm");
  eq(padRow.value.thermalBridgeAngle, 314500000000, "thermalBridgeAngle stored as clockwise nDeg");
  const outPad = reopened.library[0].footprint.pads[0];
  eq(outPad.dieLength, 12.345);
  eq(outPad.thermalBridgeWidth, 0.35);
  eq(outPad.thermalGap, 0.25);
  eq(outPad.thermalBridgeAngle, 45.5);

  // Legacy $number wrappers still decode accurately.
  const legacyDecoded = V.decode({
    dieLength: {$number: "12.345"},
    thermalBridgeWidth: {$number: "0.35"},
    thermalGap: {$number: "0.25"},
    thermalBridgeAngle: {$number: "45.5"},
  });
  deq(legacyDecoded, {dieLength: 12.345, thermalBridgeWidth: 0.35, thermalGap: 0.25, thermalBridgeAngle: 45.5});

  // Raw float in .wlib pad row is rejected by parse.
  const badPad = '{"kind":"library","formatVersion":"2.0","id":"l1","name":"L","requires":[]}\n{"kind":"pad","id":"p1","value":{"dieLength":12.345}}\n';
  assert.throws(() => M.parse(utf8(badPad)), e => e instanceof F.FormatError && /exact safe integer/.test(e.message));
}

// ---------------------------------------------------------------------------
// 5. P3: WaffleFormat2Values.encode()/decode() enforce a depth guard and throw
//    FormatError instead of RangeError stack overflow.
// ---------------------------------------------------------------------------
{
  let deep = {leaf: 1};
  for (let i = 0; i < 2000; i++) deep = {a: deep};
  assert.throws(() => V.encode(deep), e => e instanceof F.FormatError && e.code === "invalid-format" && /nested too deeply/.test(e.message));
  assert.throws(() => V.decode(deep), e => e instanceof F.FormatError && e.code === "invalid-format" && /nested too deeply/.test(e.message));
  const doc = Waffle.sheet("pcb", "DeepDoc");
  doc.items = [{id: "p1", kind: "part", def: "d1", ref: "U1", value: "V", x: 0, y: 0, angle: 0, params: deep}];
  assert.throws(() => M.createDocument(doc), e => e instanceof F.FormatError && e.code === "invalid-format" && /nested too deeply/.test(e.message));
  // Deeply nested vector arrays in mapVector / decodeVector also guard depth.
  let deepVec = [1, 2];
  for (let i = 0; i < 700; i++) deepVec = [deepVec];
  assert.throws(() => V.encode({points: deepVec}), e => e instanceof F.FormatError && e.code === "invalid-format");
  assert.throws(() => V.decode({points: deepVec}), e => e instanceof F.FormatError && e.code === "invalid-format");
}

// ---------------------------------------------------------------------------
// 6. P1: Shifted WaffleGeometry.circle3 / through3 / arcFrom3 avoid floating-
//    point cancellation on micro-arcs at A4 sheet offsets, and BoardShape.arc
//    refits radius/angles around rounded centers to stop monotonic 1nm/cycle drift.
// ---------------------------------------------------------------------------
{
  for (const r of [1e-6, 1e-5]) {
    const cx = 150, cy = 100;
    const a = [cx + r, cy], m = [cx + r * Math.SQRT1_2, cy + r * Math.SQRT1_2], b = [cx, cy + r];
    const k = G.circle3(a, m, b);
    ok(k, "circle3 resolves r=" + r + " at A4 offset");
    ok(Math.abs(k.c[0] - cx) < 1e-12 && Math.abs(k.c[1] - cy) < 1e-12, "center accurate for r=" + r);
    ok(Math.abs(k.r - r) < 1e-12, "radius accurate for r=" + r + " (got " + k.r + ")");
    const arc = G.arcFrom3(a, m, b);
    ok(arc, "arcFrom3 resolves r=" + r);
    ok(Math.abs(G.arcSweep(arc) + 90) < 1e-6, "sweep is -90 deg for r=" + r);
    const pa = G.arcPoint(arc, arc.start), pb = G.arcPoint(arc, arc.end);
    ok(Math.hypot(pa[0] - a[0], pa[1] - a[1]) < 1e-12 && Math.hypot(pb[0] - b[0], pb[1] - b[1]) < 1e-12, "arcFrom3 endpoints match input points without unrefitted center rounding");
  }
  // 1 nm micro-arc at (100, 120): right triangle inscribed in a semicircle of r = sqrt(2)/2 nm.
  const ma = [100, 120], mm = [100, 120.000001], mb = [100.000001, 120.000001];
  const mk = G.circle3(ma, mm, mb), marc = G.arcFrom3(ma, mm, mb);
  ok(mk && marc, "1 nm micro-arc resolved");
  ok(Math.abs(mk.c[0] - 100.0000005) < 1e-12 && Math.abs(mk.c[1] - 120.0000005) < 1e-12, "1 nm micro-arc center exact");
  ok(Math.abs(mk.r - Math.SQRT1_2 * 1e-6) < 1e-12, "1 nm micro-arc radius exact");
  ok(Math.abs(Math.abs(G.arcSweep(marc)) - 180) < 1e-5, "1 nm micro-arc sweep exact");

  // BoardShape.arc refitting prevents monotonic +1 nm/cycle drift on oblique fillets at A4 offsets.
  const r6 = p => [Math.round(p[0] * 1e6) / 1e6, Math.round(p[1] * 1e6) / 1e6];
  let a = [157.427869, 104.317852], m = [157.207359, 102.787617], b = [155.969394, 101.861501];
  const xs = [];
  for (let cyc = 0; cyc < 6; cyc++) {
    const raw = G.arcFrom3(a, m, b);
    const seg = S.arc(raw.c, raw.r, raw.start, raw.end, raw.ccw);
    const h = r6(S.head(seg)), t = r6(S.tail(seg)), mid = r6(S.pointAt(seg.c, seg.r, seg.start + S.sweep(seg) / 2));
    xs.push(h[0]);
    a = h; m = mid; b = t;
  }
  ok(Math.abs(xs.at(-1) - xs[0]) <= 1e-6, "fillet arc does not drift monotonically across 6 cycles: " + JSON.stringify(xs));
}

// ---------------------------------------------------------------------------
// 7. P1: STEP tessellator handles even-turn helical B-spline ribbon without
//    60x triangle explosion or ~47% inverted triangles.
// ---------------------------------------------------------------------------
{
  const N = 48, turns = 2, rIn = 1.0, rOut = 1.3, pitch = 0.8, dz = 0.15;
  const ptsIn = [], ptsOut = [];
  for (let i = 0; i < N; i++) {
    const t = i / (N - 1), th = t * turns * 2 * Math.PI, z = t * turns * pitch;
    ptsIn.push([rIn * Math.cos(th), rIn * Math.sin(th), z]);
    ptsOut.push([rOut * Math.cos(th), rOut * Math.sin(th), z + dz]);
  }
  // Open clamped cubic B-spline knot vector for N=48 control points: 45 spans -> 46 distinct knots, mults [4, 1..1, 4].
  const spans = N - 3;
  const mults = [4, ...Array(spans - 1).fill(1), 4];
  const knots = Array.from({length: spans + 1}, (_, i) => (i / spans).toFixed(6));
  const lines = [
    "ISO-10303-21;",
    "HEADER;FILE_DESCRIPTION(('helix'),'2;1');FILE_NAME('h.step','2026-01-01',(''),(''),'','','');FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));ENDSEC;",
    "DATA;",
    "#1=APPLICATION_CONTEXT('');",
    "#2=PRODUCT_CONTEXT('',#1,'mechanical');",
    "#3=PRODUCT('H','H','',(#2));",
    "#4=PRODUCT_DEFINITION_FORMATION('','',#3);",
    "#5=PRODUCT_DEFINITION('','',#4,#6);",
    "#6=PRODUCT_DEFINITION_CONTEXT('part',#1,'design');",
    "#7=PRODUCT_DEFINITION_SHAPE('','',#5);",
    "#8=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));",
    "#9=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#10))GLOBAL_UNIT_ASSIGNED_CONTEXT((#8))REPRESENTATION_CONTEXT('',''));",
    "#10=UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-5),#8,'','');",
  ];
  let nextId = 20;
  const add = s => { const id = nextId++; lines.push("#" + id + "=" + s + ";"); return id; };
  const pt = p => add("CARTESIAN_POINT('',(" + p.map(v => v.toFixed(6)).join(",") + "))");
  const inIds = ptsIn.map(pt), outIds = ptsOut.map(pt);
  const surf = add("B_SPLINE_SURFACE_WITH_KNOTS('',1,3,((" + inIds.map(id => "#" + id).join(",") + "),(" + outIds.map(id => "#" + id).join(",") + ")),.UNSPECIFIED.,.F.,.F.,.F.,(2,2),(" + mults.join(",") + "),(0.,1.),(" + knots.join(",") + "),.UNSPECIFIED.)");
  const cIn = add("B_SPLINE_CURVE_WITH_KNOTS('',3,(" + inIds.map(id => "#" + id).join(",") + "),.UNSPECIFIED.,.F.,.F.,(" + mults.join(",") + "),(" + knots.join(",") + "),.UNSPECIFIED.)");
  const cOut = add("B_SPLINE_CURVE_WITH_KNOTS('',3,(" + outIds.map(id => "#" + id).join(",") + "),.UNSPECIFIED.,.F.,.F.,(" + mults.join(",") + "),(" + knots.join(",") + "),.UNSPECIFIED.)");
  const v00 = add("VERTEX_POINT('',#" + inIds[0] + ")"), v01 = add("VERTEX_POINT('',#" + inIds[N - 1] + ")");
  const v10 = add("VERTEX_POINT('',#" + outIds[0] + ")"), v11 = add("VERTEX_POINT('',#" + outIds[N - 1] + ")");
  const dirEnd = (a, b) => {
    const d = [b[0] - a[0], b[1] - a[1], b[2] - a[2]], l = Math.hypot(...d);
    const dr = add("DIRECTION('',(" + d.map(v => (v / l).toFixed(6)).join(",") + "))");
    return add("VECTOR('',#" + dr + ",1.)");
  };
  const lStart = add("LINE('',#" + inIds[0] + ",#" + dirEnd(ptsIn[0], ptsOut[0]) + ")");
  const lEnd = add("LINE('',#" + inIds[N - 1] + ",#" + dirEnd(ptsIn[N - 1], ptsOut[N - 1]) + ")");
  const e1 = add("EDGE_CURVE('',#" + v00 + ",#" + v01 + ",#" + cIn + ",.T.)");
  const e2 = add("EDGE_CURVE('',#" + v01 + ",#" + v11 + ",#" + lEnd + ",.T.)");
  const e3 = add("EDGE_CURVE('',#" + v10 + ",#" + v11 + ",#" + cOut + ",.T.)");
  const e4 = add("EDGE_CURVE('',#" + v00 + ",#" + v10 + ",#" + lStart + ",.T.)");
  const oe1 = add("ORIENTED_EDGE('',*,*,#" + e1 + ",.T.)");
  const oe2 = add("ORIENTED_EDGE('',*,*,#" + e2 + ",.T.)");
  const oe3 = add("ORIENTED_EDGE('',*,*,#" + e3 + ",.F.)");
  const oe4 = add("ORIENTED_EDGE('',*,*,#" + e4 + ",.F.)");
  const loop = add("EDGE_LOOP('',(#" + oe1 + ",#" + oe2 + ",#" + oe3 + ",#" + oe4 + "))");
  const bound = add("FACE_OUTER_BOUND('',#" + loop + ",.T.)");
  const face = add("ADVANCED_FACE('',(#" + bound + "),#" + surf + ",.T.)");
  const shell = add("OPEN_SHELL('',(#" + face + "))");
  const sbm = add("SHELL_BASED_SURFACE_MODEL('',(#" + shell + "))");
  const rep = add("ADVANCED_BREP_SHAPE_REPRESENTATION('',(#" + sbm + "),#9)");
  add("SHAPE_DEFINITION_REPRESENTATION(#7,#" + rep + ")");
  lines.push("ENDSEC;END-ISO-10303-21;");

  const mesh = WaffleSTEPImport.tessellate(lines.join("\n"));
  ok(mesh.stats.triangles > 50 && mesh.stats.triangles < 2500, "2-turn helical ribbon stays compact (got " + mesh.stats.triangles + " triangles)");
  let inverted = 0;
  for (const g of mesh.parts) {
    const pos = g.positions, nrm = g.normals, idx = g.indices;
    for (let i = 0; i < idx.length; i += 3) {
      const i0 = idx[i] * 3, i1 = idx[i + 1] * 3, i2 = idx[i + 2] * 3;
      const ax = pos[i1] - pos[i0], ay = pos[i1 + 1] - pos[i0 + 1], az = pos[i1 + 2] - pos[i0 + 2];
      const bx = pos[i2] - pos[i0], by = pos[i2 + 1] - pos[i0 + 1], bz = pos[i2 + 2] - pos[i0 + 2];
      const cx = ay * bz - az * by, cy = az * bx - ax * bz, cz = ax * by - ay * bx;
      const len = Math.hypot(cx, cy, cz);
      if (len < 1e-12) continue;
      const nx = (nrm[i0] + nrm[i1] + nrm[i2]) / 3, ny = (nrm[i0 + 1] + nrm[i1 + 1] + nrm[i2 + 1]) / 3, nz = (nrm[i0 + 2] + nrm[i1 + 2] + nrm[i2 + 2]) / 3;
      if ((cx * nx + cy * ny + cz * nz) / len < -0.1) inverted++;
    }
  }
  eq(inverted, 0, "0 inverted triangles on 2-turn helical B-spline ribbon");
}

// ---------------------------------------------------------------------------
// 8. P2: AXIS2_PLACEMENT_3D with collinear or zero ref_direction builds a valid
//    orthonormal frame instead of collapsing Y to [0,0,0] and dropping faces.
// ---------------------------------------------------------------------------
{
  const squareStep = refDir => [
    "ISO-10303-21;",
    "HEADER;FILE_DESCRIPTION(('sq'),'2;1');FILE_NAME('s.step','2026-01-01',(''),(''),'','','');FILE_SCHEMA(('AUTOMOTIVE_DESIGN'));ENDSEC;",
    "DATA;",
    "#1=APPLICATION_CONTEXT('');",
    "#2=PRODUCT_CONTEXT('',#1,'mechanical');",
    "#3=PRODUCT('S','S','',(#2));",
    "#4=PRODUCT_DEFINITION_FORMATION('','',#3);",
    "#5=PRODUCT_DEFINITION('','',#4,#6);",
    "#6=PRODUCT_DEFINITION_CONTEXT('part',#1,'design');",
    "#7=PRODUCT_DEFINITION_SHAPE('','',#5);",
    "#8=(LENGTH_UNIT()NAMED_UNIT(*)SI_UNIT(.MILLI.,.METRE.));",
    "#9=(GEOMETRIC_REPRESENTATION_CONTEXT(3)GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((#10))GLOBAL_UNIT_ASSIGNED_CONTEXT((#8))REPRESENTATION_CONTEXT('',''));",
    "#10=UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.E-5),#8,'','');",
    "#11=CARTESIAN_POINT('',(0.,0.,0.));",
    "#12=DIRECTION('',(0.,0.,1.));",
    "#13=DIRECTION('',(" + refDir + "));",
    "#14=AXIS2_PLACEMENT_3D('',#11,#12,#13);",
    "#15=PLANE('',#14);",
    "#20=CARTESIAN_POINT('',(0.,0.,0.));#21=CARTESIAN_POINT('',(10.,0.,0.));#22=CARTESIAN_POINT('',(10.,10.,0.));#23=CARTESIAN_POINT('',(0.,10.,0.));",
    "#30=VERTEX_POINT('',#20);#31=VERTEX_POINT('',#21);#32=VERTEX_POINT('',#22);#33=VERTEX_POINT('',#23);",
    "#40=DIRECTION('',(1.,0.,0.));#41=DIRECTION('',(0.,1.,0.));#42=DIRECTION('',(-1.,0.,0.));#43=DIRECTION('',(0.,-1.,0.));",
    "#44=VECTOR('',#40,1.);#45=VECTOR('',#41,1.);#46=VECTOR('',#42,1.);#47=VECTOR('',#43,1.);",
    "#50=LINE('',#20,#44);#51=LINE('',#21,#45);#52=LINE('',#22,#46);#53=LINE('',#23,#47);",
    "#60=EDGE_CURVE('',#30,#31,#50,.T.);#61=EDGE_CURVE('',#31,#32,#51,.T.);#62=EDGE_CURVE('',#32,#33,#52,.T.);#63=EDGE_CURVE('',#33,#30,#53,.T.);",
    "#70=ORIENTED_EDGE('',*,*,#60,.T.);#71=ORIENTED_EDGE('',*,*,#61,.T.);#72=ORIENTED_EDGE('',*,*,#62,.T.);#73=ORIENTED_EDGE('',*,*,#63,.T.);",
    "#80=EDGE_LOOP('',(#70,#71,#72,#73));",
    "#81=FACE_OUTER_BOUND('',#80,.T.);",
    "#82=ADVANCED_FACE('',(#81),#15,.T.);",
    "#83=OPEN_SHELL('',(#82));",
    "#84=SHELL_BASED_SURFACE_MODEL('',(#83));",
    "#85=ADVANCED_BREP_SHAPE_REPRESENTATION('',(#84),#9);",
    "#86=SHAPE_DEFINITION_REPRESENTATION(#7,#85);",
    "ENDSEC;END-ISO-10303-21;",
  ].join("\n");

  for (const [label, dir] of [["collinear ref_direction", "0.,0.,1."], ["zero ref_direction", "0.,0.,0."]]) {
    const res = WaffleSTEPImport.tessellate(squareStep(dir));
    eq(res.stats.planar, 1, label + " keeps planar face");
    eq(res.stats.skipped, 0, label + " skips 0 faces");
    eq(res.stats.triangles, 2, label + " emits 2 triangles");
  }
}

// ---------------------------------------------------------------------------
// 9. P3: WaffleIDF.read rejects overflow / out-of-range coordinates on
//    .DRILLED_HOLES (1e308) and .PLACEMENT (1e308 and >= 1e8), setting
//    scope.holes = false when a drilled hole line is rejected.
// ---------------------------------------------------------------------------
{
  const emn = [
    ".HEADER",
    'BOARD_FILE 3.0 "Test" 2026/01/01.00:00:00 1',
    '"B" MM',
    ".END_HEADER",
    ".BOARD_OUTLINE ECAD",
    "1.6",
    "0 0 0 0",
    "0 50 0 0",
    "0 50 50 0",
    "0 0 50 0",
    "0 0 0 0",
    ".END_BOARD_OUTLINE",
    ".DRILLED_HOLES",
    "2.0 1e308 1e308 NPTH BOARD MTG ECAD",
    ".END_DRILLED_HOLES",
    ".PLACEMENT",
    '"PKG" "P1" "U1"',
    "1e308 1e308 1e308 0 TOP PLACED",
    '"PKG" "P2" "U2"',
    "1e9 0 0 0 TOP PLACED",
    '"PKG" "P3" "U3"',
    "10 20 0 0 TOP PLACED",
    ".END_PLACEMENT",
  ].join("\n") + "\n";

  const design = WaffleIDF.read(emn);
  eq(design.holes.length, 0, "1e308 drilled hole rejected at IDF parser boundary");
  eq(design.scope?.holes, false, "rejected drilled hole sets scope.holes = false");
  eq(design.parts.length, 1, "1e308 and 1e9 placements rejected, valid placement kept");
  eq(design.parts[0].ref, "U3");
}

console.log("format2-mcad-pass2-regressions: all 9 Pass 2 regression checks passed");
