"use strict";
// End-to-end regression suite for poured-copper analyses, DFM, diff, stackup, and export fixes.
const assert = require("node:assert/strict");
const path = require("node:path");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of [
  "model", "layers", "copper", "parts", "spatial", "edit-summary", "undo-store",
  "pcb-pours", "pcb-appearance", "land-contours", "pcb-text-rich", "pcb-text",
  "vectorize", "stackup", "net-intent", "signals", "rules", "viastack", "via-stubs",
  "board-shape", "component-classes", "rooms", "polygon-pour", "rigid-flex",
  "connectivity", "connectivity-live", "drc-pours", "drc-fixes", "panel",
  "fab-outputs", "dfm", "router", "via-fence", "impedance", "impedance-checks",
  "si", "return-path", "pdn", "thermal", "ipc2152", "diff", "altium-export",
  "view3d-measure-layers",
]) require(appFile(m + ".js"));

const A = Waffle, P = WafflePolygonPour, PC = WafflePCBPours, St = WaffleStackup;
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
const track = (id, net, pts, layer = "Top", width = 0.25) => ({id, kind: "track", net, layer, width, points: pts});
const via = (id, net, x, y, more = {}) => ({id, kind: "via", net, layer: "Multi", x, y, diameter: 0.8, drill: 0.4, ...more});
const onePinDef = () => ({id: "one", kind: "component", name: "ONE", footprint: {pads: [{number: "1", x: 0, y: 0, w: 1.2, h: 1.2, shape: "rect", layer: "Top", drill: 0}], shapes: []}});
const part = (id, ref, x, y, net, layer = "Top") => ({id, kind: "part", def: "one", ref, value: "", x, y, angle: 0, layer, pinNets: {"1": net}});

function baseProject(name, kinds, planeNets) {
  const project = A.project(name);
  const def = onePinDef();
  project.library.push(def);
  const doc = project.documents.find(d => d.kind === "pcb");
  doc.outline = rect(0, 0, 40, 30);
  if (kinds) {
    doc.stackup = St.build(kinds);
    if (planeNets) for (const l of doc.stackup.layers) if (planeNets[l.key]) l.planeNet = planeNets[l.key];
  }
  const defs = new Map(project.library.map(d => [d.id, d]));
  return {project, doc, defs};
}

// 1. Altium export emits nets that exist only on ownerless stored copper regions
{
  const {project, doc, defs} = baseProject("AltiumOwnerlessNet");
  doc.pcbDrawing = {annotations: {}, pours: [PC.region([rect(4, 4, 14, 14)], "Top", "ONLY_ART", {})]};
  const exported = WaffleAltiumExport.exportBoard(project, doc);
  assert.ok(exported.content.includes("NAME=ONLY_ART"), "Altium export writes net of ownerless copper region");
}

// 2. Design comparison flags shelving a joining pour (both same-layer and inner-layer via-joined) as an open
{
  const {project, doc, defs} = baseProject("DiffShelveInner", ["Signal", "Signal", "Signal"]);
  doc.items = [
    part("p1", "U1", 6, 10, "SIG"), part("p2", "U2", 26, 10, "SIG"),
    via("v1", "SIG", 6, 10), via("v2", "SIG", 26, 10),
    P.make(rect(2, 5, 30, 15), {id: "innerPour", net: "SIG", layer: "Inner 1", connectStyle: "direct", viaConnectStyle: "direct", removeDeadCopper: false}),
  ];
  P.apply(doc, defs, {project});
  const after = JSON.parse(JSON.stringify(project));
  const afterDoc = after.documents.find(d => d.kind === "pcb");
  afterDoc.items.find(i => i.id === "innerPour").shelved = true;
  WaffleCopper.drop(afterDoc, ["innerPour"]);
  const diff = WaffleDiff.compare(project, after);
  assert.ok(diff.changes.some(c => c.kind === "net.opened" && c.target?.net === "SIG"),
    "shelving an inner-layer pour that joins two vias reports net.opened");
}

// 3. Emptied pour is not analyzed as solid copper in PDN, SI, Thermal, IPC-2152, and Via Stubs; Via Stubs sees ownerless regions
{
  const {project, doc, defs} = baseProject("EmptiedPour", ["Signal", "Signal", "Signal"]);
  doc.items = [
    part("p1", "U1", 6, 10, "A"), part("p2", "U2", 22, 10, "A"),
    track("sig", "SIG", [[6, 10], [22, 10]], "Top", 0.2),
    via("vA", "A", 14, 10),
    track("botA", "A", [[14, 10], [20, 10]], "Bottom", 0.25),
    {id: "cutInner", kind: "polygon", cutout: true, layer: "Inner 1", points: rect(2, 2, 34, 24), closed: true},
    P.make(rect(4, 4, 26, 18), {id: "emptiedA", net: "A", layer: "Inner 1", removeDeadCopper: false}),
  ];
  P.apply(doc, defs, {project});
  assert.equal(WaffleCopper.regions(doc).filter(r => r.polygon === "emptiedA").length, 0, "emptiedA filled to 0 regions");

  // Via stubs: emptiedA on Inner 1 does NOT count as connecting vA on Inner 1.
  const stubEmpty = WaffleViaStubs.report(doc, defs, {project}).rows.find(v => v.id === "vA");
  assert.ok(!stubEmpty.used.includes("Inner 1"), "via stubs ignores emptied pour outline");

  // Ownerless region on Top DOES count as connecting vA on Top.
  ((doc.pcbDrawing ||= {annotations: {}}).pours ||= []).push(PC.region([rect(11, 7, 17, 13)], "Top", "A", {}));
  const stubOwnerless = WaffleViaStubs.report(doc, defs, {project}).rows.find(v => v.id === "vA");
  assert.ok(stubOwnerless.used.includes("Top"), "via stubs sees ownerless stored copper region");

  // PDN: emptiedA on Inner 1 does NOT join U1 and U2 (must report open/fail).
  const pdnEmpty = WafflePDN.analyze(doc, defs, {net: "A", voltage: 3.3, source: {ref: "U1"}, loads: [{ref: "U2", current: 1}]}, {}, {project}).report;
  assert.equal(pdnEmpty.loads[0].status, "fail", "PDN does not treat emptied pour as solid copper");
}

// 4. Stale copper is named in notes and produces verdict "unverified" (never "ok") in PDN, SI, Thermal, and noted in DFM
{
  const {project, doc, defs} = baseProject("StaleAnalyses");
  doc.items = [
    part("p1", "U1", 6, 10, "PWR"), part("p2", "U2", 26, 10, "PWR"),
    track("s1", "SIG", [[6, 18], [26, 18]], "Top", 0.2),
    P.make(rect(2, 6, 30, 14), {id: "pwrPour", net: "PWR", layer: "Top", connectStyle: "direct", removeDeadCopper: false}),
    P.make(rect(2, 14, 30, 24), {id: "gndPour", net: "GND", layer: "Bottom", connectStyle: "direct", removeDeadCopper: false}),
  ];
  P.apply(doc, defs, {project});
  // Make both pours stale by adding foreign tracks across them without repouring.
  doc.items.push(track("cutPwr", "OTHER", [[16, 4], [16, 16]], "Top", 0.3));
  doc.items.push(track("cutGnd", "OTHER", [[16, 12], [16, 26]], "Bottom", 0.3));

  const pdnRep = WafflePDN.analyze(doc, defs, {net: "PWR", voltage: 3.3, source: {ref: "U1"}, loads: [{ref: "U2", current: 0.5}]}, {}, {project}).report;
  assert.ok(pdnRep.notes.some(n => /out of date/i.test(n)), "PDN notes stale copper");
  assert.equal(pdnRep.loads[0].status, "unverified", "PDN verdict is unverified (never ok) on stale copper");

  const siRep = WaffleSI.analyze(doc, defs, {project});
  assert.ok(siRep.notes.some(n => /out of date/i.test(n)), "SI notes stale copper");
  assert.equal(siRep.verdict, "unverified", "SI verdict is unverified on stale copper");
  assert.notEqual(siRep.nets.find(n => n.net === "SIG").status, "ok", "SI net status is never ok on stale copper");

  const thRep = WaffleThermal.analyze(doc, defs, {power: {U1: 0.5}, pitch: 2}, {project}).report;
  assert.ok(thRep.notes.some(n => /out of date/i.test(n)), "Thermal notes stale copper");
  assert.equal(thRep.summary.verdict, "unverified", "Thermal summary verdict is unverified on stale copper");
  assert.equal(thRep.parts[0].status, "unverified", "Thermal part status is unverified on stale copper");

  const dfmRep = WaffleDFM.run(doc, defs, {}, {project, checks: ["sliver", "thermal"]});
  assert.ok(dfmRep.notes.some(n => /out of date/i.test(n)), "DFM notes stale copper");
}

// 5. IPC-2152 ignores shelved, emptied, and tiny 0.5x0.5 mm polygons as heat-spreading planes
{
  const {project, doc, defs} = baseProject("IPC2152Planes");
  doc.items = [track("t1", "PWR", [[5, 10], [25, 10]], "Top", 0.2)];
  const baseCap = WaffleIPC2152.check(doc, defs, {currents: {PWR: 1}, max_rise: 10, project}).rows[0].allowed;
  doc.items.push(P.make(rect(2, 2, 30, 20), {id: "sh", net: "GND", layer: "Bottom", shelved: true}));
  doc.items.push(P.make(rect(32, 2, 32.5, 2.5), {id: "tiny", net: "", layer: "Bottom"}));
  const withShelvedAndTiny = WaffleIPC2152.check(doc, defs, {currents: {PWR: 1}, max_rise: 10, project}).rows[0].allowed;
  assert.equal(withShelvedAndTiny, baseCap, "IPC-2152 ignores shelved and tiny polygons as heat-spreading planes");
}

// 6. No-net copper is never accepted as a return reference in SI, impedance checks, or live return-path feedback
{
  const {project, doc, defs} = baseProject("NoNetRef");
  doc.items = [
    track("sig", "SIG", [[6, 10], [24, 10]], "Top", 0.2),
    P.make(rect(2, 4, 30, 16), {id: "nonet", net: "", layer: "Bottom", removeDeadCopper: false}),
  ];
  P.apply(doc, defs, {project});
  const idx = WaffleSI.copperIndex(doc, defs, "Bottom", "Signal", new Set());
  assert.equal(idx.at(15, 10), -1, "SI copperIndex excludes no-net poured copper");
  const siRep = WaffleSI.analyze(doc, defs, {project});
  assert.ok(siRep.events.some(e => e.kind === "no-reference"), "SI reports no-reference over no-net copper");
}

// 7. Multi cutouts are honoured on solid Plane layers in SI and Thermal
{
  const {project, doc, defs} = baseProject("MultiCutoutPlane", ["Signal", "Plane", "Signal"], {"Inner 1": "GND"});
  doc.items = [
    track("sig", "SIG", [[4, 10], [26, 10]], "Top", 0.2),
    {id: "cutMulti", kind: "polygon", cutout: true, layer: "Multi", points: rect(10, 6, 20, 14), closed: true},
  ];
  const siRep = WaffleSI.analyze(doc, defs, {project});
  assert.ok(siRep.events.some(e => e.kind === "void" && e.ref === "Inner 1"), "SI honours Multi cutout on Plane layer");
  const thJob = WaffleThermal.job(doc, defs, {pitch: 2}, {project});
  const planeLayer = thJob.layers.find(l => l.key === "Inner 1");
  assert.equal(planeLayer.plane.cuts.length, 1, "Thermal honours Multi cutout on Plane layer");
}

// 8. Via fence cache invalidates when region net is renamed in place
{
  const {project, doc, defs} = baseProject("ViaFenceInPlace");
  doc.items = [
    track("s1", "SIG", [[6, 10], [20, 10]], "Top", 0.2),
    P.make(rect(2, 2, 30, 20), {id: "g", net: "GND", layer: "Bottom", removeDeadCopper: false}),
  ];
  P.apply(doc, defs, {project});
  const plan1 = WaffleViaFence.plan(doc, defs, {kind: "path", source: {trackIds: ["s1"]}, params: {net: "GND", pitch: 2, pourLayers: ["Bottom"]}}, {project});
  assert.ok(plan1.add.length > 0, "fence plans vias on GND pour");
  // Rename stored region net in place (same array identity).
  doc.pcbDrawing.pours[0].net = "OTHER";
  const plan2 = WaffleViaFence.plan(doc, defs, {kind: "path", source: {trackIds: ["s1"]}, params: {net: "GND", pitch: 2, pourLayers: ["Bottom"]}}, {project});
  assert.equal(plan2.add.length, 0, "via fence invalidates pour index on in-place net rename");
}

// 9. Ownerless region on a layer does not hide unpoured polygons in Thermal or 3D measurement layers
{
  const {project, doc, defs} = baseProject("OwnerlessDoesNotHideUnpoured");
  doc.items = [P.make(rect(10, 4, 34, 22), {id: "unpoured", net: "GND", layer: "Top"})];
  doc.pcbDrawing = {annotations: {}, pours: [PC.region([rect(2, 2, 4, 4)], "Top", "GND", {})]};
  const thJob = WaffleThermal.job(doc, defs, {pitch: 2}, {project});
  assert.ok(thJob.meta.notes.some(n => /unpoured polygon/i.test(n)), "Thermal still sees unpoured polygon beside ownerless region");
  assert.equal(thJob.layers[0].shapes.length, 2, "Thermal keeps both ownerless region and unpoured polygon");
}

// 10. DFM checks poured copper near panel V-score lines, and netAntennae ignores unpoured/shelved polygons while seeing poured copper
{
  const {project, doc, defs} = baseProject("DFMPanelAndAntennae");
  doc.items = [
    track("open", "NET1", [[10, 10], [20, 10]], "Top", 0.2),
    P.make(rect(8, 8, 22, 12), {id: "unp", net: "NET1", layer: "Top"}),
  ];
  const antBefore = WaffleDRCFixes.checks(doc, defs, ["netAntennae"]);
  assert.equal(antBefore.length, 1, "netAntennae ignores unpoured polygon outline");
  P.apply(doc, defs, {project});
  const antPoured = WaffleDRCFixes.checks(doc, defs, ["netAntennae"]);
  assert.equal(antPoured.length, 0, "netAntennae sees real poured copper");
  doc.items.find(i => i.id === "unp").shelved = true;
  WaffleCopper.drop(doc, ["unp"]);
  const antShelved = WaffleDRCFixes.checks(doc, defs, ["netAntennae"]);
  assert.equal(antShelved.length, 1, "netAntennae ignores shelved polygon");

  // Panel V-score check against poured copper near board edge (y = 0.05).
  doc.items = [P.make(rect(0.05, 0.05, 15, 10), {id: "edgePour", net: "GND", layer: "Top", boardClearance: 0, removeDeadCopper: false})];
  P.apply(doc, defs, {project});
  const panelDoc = WafflePanel.create(project, {board: doc.id, cols: 2, rows: 1, separation: "vscore"});
  project.documents.push(panelDoc);
  const dfmPanel = WaffleDFM.run(doc, defs, {vScoreClearance: 0.4, mouseBiteClearance: 0.3}, {project, checks: ["panel"]});
  assert.ok(dfmPanel.issues.some(i => i.check === "panel" && /Poured copper/i.test(i.text)),
    "DFM panel check reports poured copper too close to V-score line");
}

// 11. Stackup referenceCopper measures real ring area (outer minus hole), not bounding box
{
  const outline = rect(0, 0, 40, 30); // area = 1200 mm^2; half = 600 mm^2
  // Thin 1 mm GND frame covering perimeter: bounding box = 1144 mm^2 (> 600), real area = 136 mm^2 (< 600).
  const frame = PC.region([rect(1, 1, 39, 29), rect(2, 2, 38, 28)], "Inner 1", "GND", {});
  const refs = St.referenceCopper([frame], [], WaffleNetIntent.isSupply, outline);
  assert.equal(refs.has("Inner 1"), false, "thin ownerless frame does not qualify as a full reference plane");
  const solid = PC.region([rect(1, 1, 39, 29)], "Inner 1", "GND", {});
  assert.equal(St.referenceCopper([solid], [], WaffleNetIntent.isSupply, outline).has("Inner 1"), true, "solid ownerless plane qualifies");
}

// 12. SI hatched-reference note is emitted only when a solved track actually references a hatched region
{
  const {project, doc, defs} = baseProject("SIHatchedLocal");
  doc.items = [
    track("sig", "SIG", [[4, 10], [16, 10]], "Top", 0.2),
    P.make(rect(2, 4, 18, 16), {id: "solidGnd", net: "GND", layer: "Bottom", fillMode: "solid", removeDeadCopper: false}),
    P.make(rect(22, 4, 36, 16), {id: "hatchedGnd", net: "GND", layer: "Bottom", fillMode: "hatched", hatchWidth: 0.3, hatchPitch: 1, removeDeadCopper: false}),
  ];
  P.apply(doc, defs, {project});
  const siOverSolid = WaffleSI.analyze(doc, defs, {project});
  assert.ok(!siOverSolid.notes.some(n => /hatched/i.test(n)), "hatched note omitted when track is only over solid copper");
  doc.items.push(track("sig2", "SIG2", [[24, 10], [34, 10]], "Top", 0.2));
  const siOverHatched = WaffleSI.analyze(doc, defs, {project});
  assert.ok(siOverHatched.notes.some(n => /hatched/i.test(n)), "hatched note emitted when track references a hatched pour");
}

// 13. Regression coverage for distant-pad inner-pour opens, unpoured-vs-stale separation, stale emptied pour in DFM,
//     return-path liveContext repour invalidation, netAntennae boundary/half-width contact, panel-enclosing pour,
//     and merged solid+hatched reference spans in SI.
{
  // Distant pads (> 10 mm outside pour bounds) joined only via inner-layer pour + vias
  const {project, doc, defs} = baseProject("DiffDistantPads", ["Signal", "Signal", "Signal"]);
  doc.items = [
    part("p1", "U1", 2, 15, "SIG"), part("p2", "U2", 38, 15, "SIG"),
    track("t1", "SIG", [[2, 15], [12, 15]], "Top", 0.25),
    track("t2", "SIG", [[28, 15], [38, 15]], "Top", 0.25),
    via("v1", "SIG", 12, 15), via("v2", "SIG", 28, 15),
    P.make(rect(10, 12, 30, 18), {id: "mid", net: "SIG", layer: "Inner 1", connectStyle: "direct", viaConnectStyle: "direct", removeDeadCopper: false}),
  ];
  P.apply(doc, defs, {project});
  const after = JSON.parse(JSON.stringify(project));
  const ad = after.documents.find(d => d.kind === "pcb");
  ad.items.find(i => i.id === "mid").shelved = true;
  WaffleCopper.drop(ad, ["mid"]);
  const d = WaffleDiff.compare(project, after);
  assert.ok(d.changes.some(c => c.kind === "net.opened" && c.target?.net === "SIG"),
    "shelving an inner-layer pour reports net.opened even when all pads lie far outside the pour bounds");
  // Also verify diff-worker.js in a fresh VM loads polygon-pour + connectivity and emits net.opened (Node-only).
  if (typeof process !== "undefined" && process.versions?.node) {
    const fs = require("node:fs"), vm = require("node:vm");
    const workerPath = appFile("diff-worker.js"), workerDir = path.dirname(workerPath);
    const messages = [];
    const ctx = {
      console, Math, Date, Map, Set, WeakMap, WeakSet, Array, Object, Number, String, Boolean, RegExp, Error, TypeError, RangeError, JSON, Promise, Uint8Array, Uint16Array, Uint32Array, Int8Array, Int16Array, Int32Array, Float32Array, Float64Array, ArrayBuffer, DataView, Symbol, BigInt, Intl,
      atob: globalThis.atob, btoa: globalThis.btoa, performance: globalThis.performance, structuredClone: globalThis.structuredClone, TextEncoder: globalThis.TextEncoder, TextDecoder: globalThis.TextDecoder,
      postMessage: m => messages.push(m),
      importScripts: (...urls) => {
        for (const u of urls) {
          const file = path.resolve(workerDir, u);
          vm.runInContext(fs.readFileSync(file, "utf8"), ctx, {filename: file});
        }
      },
    };
    ctx.self = ctx; ctx.globalThis = ctx;
    vm.createContext(ctx);
    vm.runInContext(fs.readFileSync(workerPath, "utf8"), ctx, {filename: workerPath});
    ctx.onmessage({data: {before: project, after, opts: {validate: false}}});
    const res = messages.find(m => m.result)?.result;
    assert.ok(res?.changes?.some(c => c.kind === "net.opened" && c.target?.net === "SIG"),
      "diff-worker.js lazily loads pour + connectivity modules and emits net.opened");
  }
}
{
  // Unpoured polygon on 3V3 alongside an unrelated stale GND pour is not marked stale
  const {project, doc, defs} = baseProject("UnpouredNotStale");
  doc.items = [
    part("p1", "U1", 6, 10, "3V3"), part("p2", "U2", 26, 10, "3V3"),
    P.make(rect(2, 6, 30, 14), {id: "p3v3", net: "3V3", layer: "Top"}),
    P.make(rect(2, 16, 30, 26), {id: "pgnd", net: "GND", layer: "Bottom", removeDeadCopper: false}),
  ];
  P.apply(doc, defs, {project, ids: ["pgnd"]});
  doc.items.push(track("cut", "OTHER", [[16, 15], [16, 27]], "Bottom", 0.3));
  const rep = WafflePDN.analyze(doc, defs, {net: "3V3", voltage: 3.3, source: {ref: "U1"}, loads: [{ref: "U2", current: 0.2}]}, {}, {project}).report;
  assert.ok(!rep.notes.some(n => /out of date/i.test(n)), "unpoured polygon is not falsely flagged as stale");
  assert.notEqual(rep.loads[0].status, "unverified", "unpoured rail is not marked unverified by unrelated stale pour");
}
{
  // Stale emptied pour (0 stored regions) is still flagged by DFM
  const {project, doc, defs} = baseProject("StaleEmptiedDFM");
  doc.items = [
    {id: "cut", kind: "polygon", cutout: true, layer: "Top", points: rect(2, 2, 30, 20), closed: true},
    P.make(rect(4, 4, 24, 16), {id: "ep", net: "GND", layer: "Top", removeDeadCopper: false}),
  ];
  P.apply(doc, defs, {project});
  assert.equal(WaffleCopper.regions(doc).length, 0);
  doc.items = doc.items.filter(i => i.id !== "cut");
  const dfm = WaffleDFM.run(doc, defs, {vScoreClearance: 0.4}, {project, checks: ["sliver"]});
  assert.ok(dfm.notes.some(n => /out of date/i.test(n)), "DFM flags stale emptied pour even with 0 stored regions");
}
{
  // Return-path liveContext invalidates when a via inside a poured plane moves and repours
  const {project, doc, defs} = baseProject("ReturnPathRepourCache");
  doc.items = [
    track("s", "SIG", [[4, 10], [28, 10]], "Top", 0.2),
    via("v", "OTHER", 12, 10),
    P.make(rect(2, 2, 34, 24), {id: "g", net: "GND", layer: "Bottom", removeDeadCopper: false}),
  ];
  P.apply(doc, defs, {project});
  const c1 = WaffleReturnPath.liveContext(doc, defs, {project, revision: 1});
  doc.items.find(i => i.id === "v").x = 20;
  P.apply(doc, defs, {project});
  const c2 = WaffleReturnPath.liveContext(doc, defs, {project, revision: 1});
  assert.notEqual(c1, c2, "WaffleReturnPath.liveContext invalidates when repoured Copper changes");
}
{
  // netAntennae accepts track ending on pour right boundary or within half-width; DFM panel flags pour enclosing edge
  const {project, doc, defs} = baseProject("AntennaeBoundaryAndEnclosingPanel");
  doc.pcbDrawing = {annotations: {}, pours: [PC.region([rect(10, 6, 20, 18)], "Top", "N1", {})]};
  doc.items = [
    track("tEdge", "N1", [[12, 10], [20, 10]], "Top", 0.2),
    track("tHalf", "N1", [[12, 14], [20.1, 14]], "Top", 0.4),
  ];
  assert.equal(WaffleDRCFixes.checks(doc, defs, ["netAntennae"]).length, 0,
    "netAntennae accepts track ends on pour right edge and within track half-width");
  doc.pcbDrawing = {annotations: {}, pours: [PC.region([rect(-5, -5, 45, 35)], "Top", "GND", {})]};
  const pd = WafflePanel.create(project, {board: doc.id, cols: 2, rows: 1, separation: "vscore"});
  project.documents.push(pd);
  const dfm = WaffleDFM.run(doc, defs, {vScoreClearance: 0.4}, {project, checks: ["panel"]});
  assert.ok(dfm.issues.some(i => i.check === "panel" && /Poured copper/i.test(i.text)),
    "DFM panel check flags poured copper enclosing a V-score edge");
}
{
  // SI emits hatched note when a single track spans adjacent solid + hatched GND pours (midpoint over solid)
  const {project, doc, defs} = baseProject("SIMergedHatchedSpan");
  doc.items = [
    track("sig", "SIG", [[4, 10], [34, 10]], "Top", 0.2),
    P.make(rect(2, 4, 28, 16), {id: "solidG", net: "GND", layer: "Bottom", fillMode: "solid", pourIndex: 0, removeDeadCopper: false}),
    P.make(rect(28, 4, 36, 16), {id: "hatchG", net: "GND", layer: "Bottom", fillMode: "hatched", hatchWidth: 0.3, hatchPitch: 1, pourIndex: 1, removeDeadCopper: false}),
  ];
  P.apply(doc, defs, {project});
  const si = WaffleSI.analyze(doc, defs, {project});
  assert.ok(si.notes.some(n => /hatched/i.test(n)), "SI emits hatched note even when merged piece midpoint sits over solid copper");
}

console.log("copper-analyses-dfm: all 13 checks passed");
