"use strict";
const assert = require("assert");
const path = require("path");
const APP = path.resolve(__dirname, "../../app");
require(path.join(APP, "kernel/model/model.js"));
require(path.join(APP, "shared/geometry-graphics/geometry.js"));
require(path.join(APP, "packages/insights/net-intent.js"));
require(path.join(APP, "packages/impedance/impedance.js"));
require(path.join(APP, "packages/pcb-stackup/stackup-materials.js"));
require(path.join(APP, "packages/pcb-stackup/stackup.js"));
require(path.join(APP, "packages/pcb-stackup/viastack.js"));
require(path.join(APP, "packages/drc/rules.js"));
require(path.join(APP, "packages/si/si.js"));
require(path.join(APP, "packages/si/return-path.js"));

const RP = globalThis.WaffleReturnPath;
const St = globalThis.WaffleStackup;
const defs = new Map();

function make4LayerBoard(items = []) {
  const doc = {
    id: "pcb-live-rp", kind: "pcb",
    outline: [[0, 0], [60, 0], [60, 40], [0, 40]],
    stackup: St.preset("4"),
    items
  };
  return doc;
}

// 1. Continuous solid GND plane on Inner 1 -> clean OK status.
{
  const doc = make4LayerBoard([
    {id: "p1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]}
  ]);
  const rep = RP.evaluateLive(doc, defs, {
    net: "CLK",
    preview: {
      layer: "Top", width: 0.2,
      preview: [{points: [[5, 20], [25, 20]], width: 0.2, layer: "Top", net: "CLK", head: true}],
      vias: []
    }
  }, {revision: 1});
  assert.strictEqual(rep.status, "ok", "continuous plane should be ok");
  assert.strictEqual(rep.issues.length, 0);
  assert.ok(rep.summary.includes("GND"), "summary should name active reference net: " + rep.summary);
}

// 2. Reference plane void on Inner 1 -> detects void & Z0 discontinuity jump to Inner 2.
{
  const doc = make4LayerBoard([
    // Inner 1 covers left [0..15] and right [25..60], leaving a 10 mm void from x=15..25.
    {id: "p1a", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [15, 0], [15, 40], [0, 40]]},
    {id: "p1b", kind: "polygon", layer: "Inner 1", net: "GND", points: [[25, 0], [60, 0], [60, 40], [25, 40]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]}
  ]);
  const rep = RP.evaluateLive(doc, defs, {
    net: "DATA0",
    preview: {
      layer: "Top", width: 0.2,
      preview: [{points: [[10, 20], [30, 20]], width: 0.2, layer: "Top", net: "DATA0", head: true}],
      vias: []
    }
  }, {revision: 2});
  assert.strictEqual(rep.status, "fail", "void should fail");
  const v = rep.issues.find(i => i.kind === "void");
  assert.ok(v, "expected void issue");
  assert.strictEqual(v.ref, "Inner 1");
  assert.ok(Math.abs(v.len - 10) < 0.05, "void length should be ~10 mm, got " + v.len);
  assert.ok(v.zNom > 0 && v.zAct > v.zNom, `expected impedance jump over void: zNom=${v.zNom}, zAct=${v.zAct}`);
  assert.ok(rep.summary.includes("Ref void"), "summary should mention void: " + rep.summary);
}

// 3. Plane split crossing (GND -> 3V3 on Inner 1).
{
  const doc = make4LayerBoard([
    {id: "p1a", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [20, 0], [20, 40], [0, 40]]},
    {id: "p1b", kind: "polygon", layer: "Inner 1", net: "3V3", points: [[20, 0], [60, 0], [60, 40], [20, 40]]}
  ]);
  const rep = RP.evaluateLive(doc, defs, {
    net: "SPI_CLK",
    preview: {
      layer: "Top", width: 0.2,
      preview: [{points: [[10, 20], [30, 20]], width: 0.2, layer: "Top", net: "SPI_CLK", head: true}],
      vias: []
    }
  }, {revision: 3});
  assert.strictEqual(rep.status, "fail", "split crossing should fail");
  const sp = rep.issues.find(i => i.kind === "split-crossing");
  assert.ok(sp, "expected split-crossing issue");
  assert.strictEqual(sp.from, "GND");
  assert.strictEqual(sp.to, "3V3");
  assert.ok(rep.summary.includes("Plane split"), "summary should mention split: " + rep.summary);
}

// 4. Layer-change via (Top -> Bottom) with same-net GND planes on Inner 1 and Inner 2:
//    missing return via -> suggests companion stitching via -> apply -> status becomes ok!
{
  const doc = make4LayerBoard([
    {id: "p1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]}
  ]);
  const live = {
    net: "ETH_TX",
    preview: {
      layer: "Bottom", width: 0.2,
      preview: [
        {points: [[10, 20], [25, 20]], width: 0.2, layer: "Top", net: "ETH_TX", head: false},
        {points: [[25, 20], [40, 20]], width: 0.2, layer: "Bottom", net: "ETH_TX", head: true}
      ],
      vias: [{x: 25, y: 20, diameter: 0.6, drill: 0.3, net: "ETH_TX"}]
    }
  };
  const rep1 = RP.evaluateLive(doc, defs, live, {revision: 1});
  assert.strictEqual(rep1.status, "fail", "missing return via should fail");
  assert.strictEqual(rep1.vias.length, 1);
  assert.strictEqual(rep1.vias[0].kind, "missing-via");
  assert.ok(rep1.suggestedVia && rep1.suggestedVia.net === "GND", "should suggest a GND stitching via");
  assert.ok(Math.hypot(rep1.suggestedVia.at[0] - 25, rep1.suggestedVia.at[1] - 20) <= 1.2, "suggested via should be close to signal via");

  // Apply the suggested companion via and re-evaluate at next revision.
  RP.apply(doc, rep1.suggestedVia);
  const rep2 = RP.evaluateLive(doc, defs, live, {revision: 2});
  assert.strictEqual(rep2.status, "ok", "after adding companion via, status should be ok");
  assert.strictEqual(rep2.vias[0].kind, "via");
  assert.strictEqual(rep2.suggestedVia, null);
}

// 5. Layer-change via between different reference nets (GND -> 3V3):
//    fails without stitching capacitor, passes with nearby stitching cap.
{
  const doc = make4LayerBoard([
    {id: "p1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "3V3", points: [[0, 0], [60, 0], [60, 40], [0, 40]]}
  ]);
  const live = {
    net: "DDR_DQ0",
    preview: {
      layer: "Bottom", width: 0.15,
      preview: [
        {points: [[10, 20], [25, 20]], width: 0.15, layer: "Top", net: "DDR_DQ0", head: false},
        {points: [[25, 20], [40, 20]], width: 0.15, layer: "Bottom", net: "DDR_DQ0", head: true}
      ],
      vias: [{x: 25, y: 20, diameter: 0.5, drill: 0.25, net: "DDR_DQ0"}]
    }
  };
  const rep1 = RP.evaluateLive(doc, defs, live, {revision: 1});
  assert.strictEqual(rep1.status, "fail");
  assert.strictEqual(rep1.vias[0].kind, "net-change");

  doc.items.push({id: "c1", kind: "part", ref: "C10", x: 26.5, y: 21, pinNets: {"1": "3V3", "2": "GND"}});
  const rep2 = RP.evaluateLive(doc, defs, live, {revision: 2});
  assert.strictEqual(rep2.status, "ok");
  assert.strictEqual(rep2.vias[0].kind, "capacitor");
}

// 6. Differential pair live preview + performance budget check (< 1 ms/frame cached).
{
  const doc = make4LayerBoard([
    {id: "p1a", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [18, 0], [18, 40], [0, 40]]},
    {id: "p1b", kind: "polygon", layer: "Inner 1", net: "GND", points: [[22, 0], [60, 0], [60, 40], [22, 40]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]}
  ]);
  const live = {
    net: null,
    pair: {name: "USB", positive: "USB_DP", negative: "USB_DN"},
    preview: {
      layer: "Top", width: 0.18, gap: 0.18,
      preview: [
        {points: [[10, 20], [30, 20]], width: 0.18, layer: "Top", net: "USB_DP", head: true},
        {points: [[10, 20.36], [30, 20.36]], width: 0.18, layer: "Top", net: "USB_DN", head: true}
      ],
      vias: []
    }
  };
  const first = RP.evaluateLive(doc, defs, live, {revision: 1});
  assert.strictEqual(first.status, "fail");
  assert.ok(first.issues.filter(i => i.kind === "void").length >= 2, "both P and N tracks should report the void");

  // Warm cache benchmark: 100 pointer-move evaluations.
  const t0 = performance.now();
  for (let k = 0; k < 100; k++) {
    live.preview.preview[0].points[1] = [30 + k * 0.05, 20];
    live.preview.preview[1].points[1] = [30 + k * 0.05, 20.36];
    RP.evaluateLive(doc, defs, live, {revision: 1});
  }
  const dt = performance.now() - t0;
  assert.ok(dt < 250, `expected 100 cached live evaluations < 250 ms, took ${dt.toFixed(1)} ms`);
}

// 7. suggest() safety: SMD pads (rotated & axis-aligned), unplated holes, oversized THT pads across 2mm cells,
//    copper fills, keepouts, SMD GND pad NOT acting as stitching bridge, empty outline=[], and boardShape cutouts.
{
  const obsDefs = new Map([
    ["qfn", {
      id: "qfn",
      footprint: {
        pads: [{number: "1", x: 0, y: 0, w: 2.4, h: 0.8, angle: 45}],
        shapes: [{kind: "path", points: [[2.5, -2.5], [4.5, -2.5], [4.5, 2.5], [2.5, 2.5]], fill: true, keepout: true, keepoutRestrictions: 1}]
      }
    }]
  ]);

  // 7a. Ring around [25, 20]: rotated U1 pad covers N/NW-E (270/315 deg), GND SMD pad covers SE (45 deg),
  //     oversized THT pad centered at [27.5, 20] (cell x=26..28) covers E (0 deg), unplated hole covers S (90 deg),
  //     copper fill covers NW (225 deg), signal tracks cover E/W -> leaving SW (135 deg) [24.434, 20.566] clear!
  const ringBlockers = [
    {id: "p1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
    {id: "u1", kind: "part", def: "qfn", ref: "U1", x: 25.4, y: 19.1, angle: 0, pinNets: {"1": "NET_A"}},
    // Ground SMD pad at 25.4, 20.5 MUST NOT count as a via bridge for layer change Top -> Bottom, and blocks 45 deg.
    {id: "gp", kind: "pad", x: 25.4, y: 20.5, w: .5, h: .5, layer: "Top", net: "GND"},
    // Oversized THT pad centered at 27.5, 20 (in cell x=26..28), radius 1.7 reaches into x=25.8!
    {id: "bigtht", kind: "pad", x: 27.5, y: 20, w: 3.4, h: 3.4, drill: 1.0, plated: true, net: "VCC"},
    // Unplated hole south (90 deg) and copper fill track north-west (225 deg).
    {id: "uh", kind: "pad", x: 25, y: 21.6, w: 0.8, h: 0.8, drill: 0.6, plated: false},
    {id: "fill", kind: "track", layer: "Top", net: "OTHER", fill: true, points: [[23.8, 18.5], [25.0, 18.5], [25.0, 19.7], [23.8, 19.7]]}
  ];
  const docObs = make4LayerBoard(ringBlockers);
  const liveVia = {
    net: "SIG",
    preview: {
      layer: "Bottom", width: 0.2,
      preview: [
        {points: [[15, 20], [25, 20]], width: 0.2, layer: "Top", net: "SIG", head: false},
        {points: [[25, 20], [35, 20]], width: 0.2, layer: "Bottom", net: "SIG", head: true}
      ],
      vias: [{x: 25, y: 20, diameter: 0.6, drill: 0.3, net: "SIG"}]
    }
  };
  const rep = RP.evaluateLive(docObs, obsDefs, liveVia, {revision: 1});
  assert.strictEqual(rep.vias[0].kind, "missing-via", "GND SMD pad must not satisfy via stitching");
  const sug = rep.suggestedVia;
  assert.ok(sug, "expected a clear south-west candidate");
  assert.ok(sug.at[0] < 24.7 && sug.at[1] > 20.2, "suggested via should select SW candidate avoiding all obstacles: " + JSON.stringify(sug));
  // Ensure the returned site is genuinely clear of oversized THT pad in neighbor cell.
  assert.ok(Math.hypot(sug.at[0] - 27.5, sug.at[1] - 20) >= 1.7 + 0.3 + 0.2 - 1e-6);

  // 7b. When ALL candidates around [25, 20] are blocked by a huge keepout polygon, suggest() returns null.
  const koDoc = make4LayerBoard([
    {id: "p1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
    {id: "ko", kind: "polygon", layer: "Top", keepout: true, keepoutRestrictions: 1, points: [[20, 15], [30, 15], [30, 25], [20, 25]]}
  ]);
  const repBlocked = RP.evaluateLive(koDoc, obsDefs, liveVia, {revision: 1});
  assert.strictEqual(repBlocked.vias[0].kind, "missing-via");
  assert.strictEqual(repBlocked.suggestedVia, null, "via keepout should block all candidates");
  assert.ok(repBlocked.summary.includes("GND"), "blocked missing-via should still identify GND net in summary: " + repBlocked.summary);

  // 7c. Empty doc.outline = [] must not reject all 16 candidates.
  const emptyOutlineDoc = make4LayerBoard([
    {id: "p1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]}
  ]);
  emptyOutlineDoc.outline = [];
  const repEmptyOutline = RP.evaluateLive(emptyOutlineDoc, defs, liveVia, {revision: 1});
  assert.ok(repEmptyOutline.suggestedVia, "empty outline=[] should still allow suggesting a stitching via");

  // 7d. WaffleBoardShape outline and cutouts are respected by suggest().
  require(path.join(APP, "kernel/geometry/resolved-geometry-curves.js"));
  require(path.join(APP, "kernel/geometry/board-shape-core.js"));
  const BS = globalThis.WaffleBoardShape;
  const cutoutDoc = make4LayerBoard([
    {id: "p1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]}
  ]);
  cutoutDoc.outline = [[0, 0], [25.5, 0], [25.5, 40], [0, 40]];
  const holeCut = [
    BS.line([20, 19.6], [25.2, 19.6]), BS.line([25.2, 19.6], [25.2, 20.4]),
    BS.line([25.2, 20.4], [20, 20.4]), BS.line([20, 20.4], [20, 19.6])
  ];
  const outerContour = [
    BS.line([0, 0], [25.5, 0]), BS.line([25.5, 0], [25.5, 40]),
    BS.line([25.5, 40], [0, 40]), BS.line([0, 40], [0, 0])
  ];
  cutoutDoc.boardShape = {version: 1, contour: outerContour, cutouts: [holeCut], sig: BS.signature(cutoutDoc.outline)};
  const repCutout = RP.evaluateLive(cutoutDoc, defs, liveVia, {revision: 1});
  assert.ok(repCutout.suggestedVia, "expected site inside boardShape outside cutout");
  assert.ok(repCutout.suggestedVia.at[0] <= 25.5, "suggested via must stay inside boardShape outline");
  assert.ok(!(repCutout.suggestedVia.at[0] >= 20 && repCutout.suggestedVia.at[0] <= 25.2 && repCutout.suggestedVia.at[1] >= 19.6 && repCutout.suggestedVia.at[1] <= 20.4),
    "suggested via must avoid boardShape cutout: " + JSON.stringify(repCutout.suggestedVia));

  // 7e. Non-copper layers (Silk, Top Silk, Mechanical 1) never act as via obstacles or liveContext tracks.
  assert.strictEqual(St.copperIndex("Silk"), -1);
  const nonCopperDefs = new Map([
    ["ncPart", {
      id: "ncPart",
      footprint: {
        pads: [{number: "1", x: 0, y: 0, w: 8, h: 8, layer: "Silk"}],
        shapes: [
          {kind: "path", layer: "Top Silk", fill: true, points: [[-6, -6], [6, -6], [6, 6], [-6, 6]]},
          {kind: "path", layer: "Mechanical 1", width: 2, points: [[-6, 0], [6, 0]]}
        ]
      }
    }]
  ]);
  const nonCopperDoc = make4LayerBoard([
    {id: "p1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
    {id: "nc1", kind: "part", def: "ncPart", ref: "U9", x: 25, y: 20, angle: 0},
    {id: "ncg", kind: "graphic", layer: "Mechanical 1", fill: true, points: [[20, 15], [30, 15], [30, 25], [20, 25]]},
    {id: "nct", kind: "track", layer: "Silk", width: 2, net: "FAKE", points: [[20, 20], [30, 20]]}
  ]);
  const repNonCopper = RP.evaluateLive(nonCopperDoc, nonCopperDefs, liveVia, {revision: 1});
  assert.ok(repNonCopper.suggestedVia, "Silk/Mechanical shapes must not block suggestedVia");
  assert.strictEqual(RP.liveContext(nonCopperDoc, nonCopperDefs, {revision: 1}).tracksByNet.has("FAKE"), false, "non-copper tracks must be excluded from liveContext");

  // 7f. Keepout bitmasks (0, 1, 2) and layer="Keepout" items (without keepout:true) across items & footprints, plus drc().
  const allowKoDefs = new Map([
    ["koTrackFp", {id: "koTrackFp", footprint: {pads: [], shapes: [{kind: "path", layer: "Top", fill: true, keepout: true, keepoutRestrictions: 2, points: [[-5, -5], [5, -5], [5, 5], [-5, 5]]}]}}],
    ["koLayerFp", {id: "koLayerFp", footprint: {pads: [], shapes: [{kind: "path", layer: "Keepout", fill: true, points: [[-5, -5], [5, -5], [5, 5], [-5, 5]]}]}}]
  ]);
  const nonBlockingKoDoc = make4LayerBoard([
    {id: "p1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
    {id: "ko0", kind: "polygon", layer: "Top", keepout: true, keepoutRestrictions: 0, points: [[20, 15], [30, 15], [30, 25], [20, 25]]},
    {id: "ko0l", kind: "graphic", layer: "Keepout", fill: true, keepoutRestrictions: 0, points: [[20, 15], [30, 15], [30, 25], [20, 25]]},
    {id: "ko2", kind: "graphic", layer: "Top", keepout: true, fill: true, keepoutRestrictions: 2, points: [[20, 15], [30, 15], [30, 25], [20, 25]]},
    {id: "ko2l", kind: "polygon", layer: "Keepout", keepoutRestrictions: 2, points: [[20, 15], [30, 15], [30, 25], [20, 25]]},
    {id: "kofp2", kind: "part", def: "koTrackFp", ref: "U10", x: 25, y: 20, angle: 0}
  ]);
  const repNonBlockKo = RP.evaluateLive(nonBlockingKoDoc, allowKoDefs, liveVia, {revision: 1});
  assert.ok(repNonBlockKo.suggestedVia, "keepoutRestrictions 0 and 2 (track-only) must not block stitching via");

  for (const [label, blocker, defsUsed] of [
    ["graphic layer Keepout (no keepout flag)", {id: "kol1", kind: "graphic", layer: "Keepout", fill: true, points: [[20, 15], [30, 15], [30, 25], [20, 25]]}, defs],
    ["polygon layer Keepout bit 1", {id: "kol2", kind: "polygon", layer: "Keepout", keepoutRestrictions: 1, points: [[20, 15], [30, 15], [30, 25], [20, 25]]}, defs],
    ["footprint shape layer Keepout", {id: "kolfp", kind: "part", def: "koLayerFp", ref: "U11", x: 25, y: 20, angle: 0}, allowKoDefs]
  ]) {
    const bDoc = make4LayerBoard([
      {id: "p1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
      {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
      blocker
    ]);
    assert.strictEqual(RP.evaluateLive(bDoc, defsUsed, liveVia, {revision: 1}).suggestedVia, null, label + " must block stitching via");
  }

  // DRC with bitmask keepouts must not throw TypeError and must respect via restriction bit.
  {
    const R = globalThis.WaffleRules;
    const drcDoc = make4LayerBoard([
      {id: "p1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
      {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
      {id: "t1", kind: "track", net: "SIG", layer: "Top", width: 0.2, points: [[10, 20], [25, 20]]},
      {id: "v1", kind: "via", net: "SIG", x: 25, y: 20, diameter: 0.6, drill: 0.3, layer: "Multi"},
      {id: "t2", kind: "track", net: "SIG", layer: "Bottom", width: 0.2, points: [[25, 20], [35, 20]]},
      {id: "ko", kind: "polygon", layer: "Keepout", keepoutRestrictions: 1, points: [[20, 15], [30, 15], [30, 25], [20, 25]]}
    ]);
    const rpRule = {m1: x => x.net === "SIG", distance: 1, capDistance: 5, minVoid: .05, voids: true, splits: true, layerChange: true};
    const flags = [], notes = [];
    RP.drc(drcDoc, defs, {R, rules: [rpRule], flag: (_r, f) => flags.push(f), notes});
    assert.strictEqual(notes.length, 0, "DRC should not catch TypeError on bitmask keepout: " + notes);
    assert.strictEqual(flags.length, 1);
    assert.strictEqual(flags[0].fix, undefined, "via keepout mask 1 blocks DRC stitching via fix");
  }
}

// 8. ReturnPath design rules via WaffleRules.resolver (priority, disabled sets, minVoid, distances, diff-pair per-net scoping).
{
  const R = globalThis.WaffleRules;
  const projectOf = (doc, rules) => { const p = {format: "atrium", version: 1, name: "P", library: [], documents: [doc]}; R.store(doc, p, rules); return p; };
  const doc = make4LayerBoard([
    // 10 mm void x=15..25 on Inner 1; GND via at (25.7, 20) (distance 0.7 mm from (25, 20)); GND -> 3V3 test via + cap.
    {id: "p1a", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [15, 0], [15, 40], [0, 40]]},
    {id: "p1b", kind: "polygon", layer: "Inner 1", net: "GND", points: [[25, 0], [60, 0], [60, 40], [25, 40]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
    {id: "gv", kind: "via", net: "GND", x: 25.7, y: 20, diameter: .6, drill: .3, layer: "Multi"}
  ]);
  const rules = R.create();
  rules.ruleSets = [{name: "Main", enabled: true}, {name: "Off", enabled: false}];
  rules.list = rules.list.filter(r => r.type !== "returnPath");
  // Disabled rule set entry (even at priority 0) must be ignored.
  rules.list.push({
    id: "rp-disabled", type: "returnPath", name: "Disabled", set: "Off", enabled: true, priority: 0,
    scope: {kind: "net", value: "CLK"}, voids: false, splits: false, layerChange: false, distance: 10, capDistance: 10, minVoid: 50
  });
  // Priority 1 active rule: tight distance=0.4 mm makes the 0.7 mm GND via fail, and minVoid=12 suppresses the 10 mm void!
  rules.list.push({
    id: "rp-clk-hi", type: "returnPath", name: "TightVia", set: "Main", enabled: true, priority: 1,
    scope: {kind: "net", value: "CLK"}, voids: true, splits: true, layerChange: true, distance: 0.4, capDistance: 2, minVoid: 12
  });
  // Priority 2 lower-priority rule (must lose to priority 1): distance=2.0.
  rules.list.push({
    id: "rp-clk-lo", type: "returnPath", name: "LooseVia", set: "Main", enabled: true, priority: 2,
    scope: {kind: "net", value: "CLK"}, voids: true, splits: true, layerChange: true, distance: 2.0, capDistance: 5, minVoid: 0.05
  });
  const project = projectOf(doc, rules);
  const live = {
    net: "CLK",
    preview: {
      layer: "Bottom", width: 0.2,
      preview: [
        {points: [[10, 20], [25, 20]], width: 0.2, layer: "Top", net: "CLK", head: false},
        {points: [[25, 20], [40, 20]], width: 0.2, layer: "Bottom", net: "CLK", head: true}
      ],
      vias: [{x: 25, y: 20, diameter: 0.6, drill: 0.3, net: "CLK"}]
    }
  };
  const repRule = RP.evaluateLive(doc, defs, live, {project, revision: 1});
  assert.strictEqual(repRule.issues.filter(i => i.kind === "void").length, 0, "10 mm void suppressed by minVoid=12 rule");
  assert.strictEqual(repRule.vias[0].kind, "missing-via", "0.7 mm via exceeds priority-1 distance=0.4 rule (ignoring disabled & lower-priority rules)");

  // Custom capDistance=2 fails net-change stitching capacitor at 3 mm (whereas default 5 mm passes).
  const capRuleDoc = make4LayerBoard([
    {id: "p1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "3V3", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
    {id: "c1", kind: "part", ref: "C11", x: 28, y: 20, pinNets: {"1": "3V3", "2": "GND"}}
  ]);
  const capLive = {
    net: "CLK",
    preview: {
      layer: "Bottom", width: 0.2,
      preview: [
        {points: [[10, 20], [25, 20]], width: 0.2, layer: "Top", net: "CLK", head: false},
        {points: [[25, 20], [35, 20]], width: 0.2, layer: "Bottom", net: "CLK", head: true}
      ],
      vias: [{x: 25, y: 20, diameter: 0.6, drill: 0.3, net: "CLK"}]
    }
  };
  assert.strictEqual(RP.evaluateLive(capRuleDoc, defs, capLive, {revision: 1}).vias[0].kind, "capacitor");
  const capProj = projectOf(capRuleDoc, rules);
  assert.strictEqual(RP.evaluateLive(capRuleDoc, defs, capLive, {project: capProj, revision: 1}).vias[0].kind, "net-change", "capDistance=2 rule should fail cap at 3 mm");

  // Per-net rules in a differential pair: disable voids/layerChange for USB_DP while keeping defaults for USB_DN.
  const pairDoc = make4LayerBoard([
    {id: "p1a", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [18, 0], [18, 40], [0, 40]]},
    {id: "p1b", kind: "polygon", layer: "Inner 1", net: "GND", points: [[22, 0], [60, 0], [60, 40], [22, 40]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]}
  ]);
  const pairRules = R.create();
  pairRules.list = pairRules.list.filter(r => r.type !== "returnPath");
  pairRules.list.push({
    id: "rp-dp-only", type: "returnPath", name: "DPOnly", enabled: true, priority: 1,
    scope: {kind: "net", value: "USB_DP"}, voids: false, splits: false, layerChange: false, distance: 1, capDistance: 5, minVoid: 0.05
  });
  const pairProj = projectOf(pairDoc, pairRules);
  const pairLive = {
    net: null, pair: {name: "USB", positive: "USB_DP", negative: "USB_DN"},
    preview: {
      layer: "Bottom", width: 0.18, gap: 0.18,
      preview: [
        {points: [[10, 20], [25, 20]], width: 0.18, layer: "Top", net: "USB_DP", head: false},
        {points: [[25, 20], [35, 20]], width: 0.18, layer: "Bottom", net: "USB_DP", head: true},
        {points: [[10, 20.36], [25, 20.36]], width: 0.18, layer: "Top", net: "USB_DN", head: false},
        {points: [[25, 20.36], [35, 20.36]], width: 0.18, layer: "Bottom", net: "USB_DN", head: true}
      ],
      vias: [
        {x: 25, y: 20, diameter: 0.5, net: "USB_DP"},
        {x: 25, y: 20.36, diameter: 0.5, net: "USB_DN"}
      ]
    }
  };
  const pairRep = RP.evaluateLive(pairDoc, defs, pairLive, {project: pairProj, revision: 1});
  assert.ok(pairRep.issues.every(i => i.net === "USB_DN"), "USB_DP voids must be suppressed while USB_DN voids stay reported");
  assert.strictEqual(pairRep.vias.length, 1);
  assert.strictEqual(pairRep.vias[0].net, "USB_DN");
}

// 9. evaluateLive edge cases: antipad, partial/no-ref/unassigned-plane warnings, POWER filter,
//    CPWG/etch/rigid-flex Z0, diff-pair P+N headRefs, unstarted through-via destination leg, 3-layer & HDI chains.
{
  // 9a. Antipad exclusion around signal via suppresses tiny void inside antipad radius.
  const antiDoc = make4LayerBoard([
    {id: "p1a", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [24.2, 0], [24.2, 40], [0, 40]]},
    {id: "p1b", kind: "polygon", layer: "Inner 1", net: "GND", points: [[25.8, 0], [60, 0], [60, 40], [25.8, 40]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
    {id: "gv", kind: "via", net: "GND", x: 26, y: 20, diameter: .5, drill: .25, layer: "Multi"}
  ]);
  const antiRep = RP.evaluateLive(antiDoc, defs, {
    net: "CLK",
    preview: {
      layer: "Bottom", width: 0.2,
      preview: [
        {points: [[10, 20], [25, 20]], width: 0.2, layer: "Top", net: "CLK", head: false},
        {points: [[25, 20], [40, 20]], width: 0.2, layer: "Bottom", net: "CLK", head: true}
      ],
      vias: [{x: 25, y: 20, diameter: 0.6, drill: 0.3, net: "CLK"}]
    }
  }, {revision: 1});
  assert.strictEqual(antiRep.status, "ok", "void inside pending via antipad should be excused");
  assert.strictEqual(antiRep.issues.length, 0);

  // 9b. Partial reference warning.
  const partialDoc = make4LayerBoard([
    {id: "p1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [60, 0], [60, 20.05], [0, 20.05]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]}
  ]);
  const partialRep = RP.evaluateLive(partialDoc, defs, {
    net: "CLK",
    preview: {layer: "Top", width: 0.3, preview: [{points: [[10, 20], [30, 20]], width: 0.3, layer: "Top", net: "CLK", head: true}], vias: []}
  }, {revision: 1});
  assert.strictEqual(partialRep.status, "warn");
  assert.strictEqual(partialRep.issues[0].kind, "partial");

  // 9c. No-reference warning: single-copper-layer flex substack segment AND via with voided side.
  require(path.join(APP, "kernel/geometry/land-contours.js"));
  require(path.join(APP, "packages/pcb-stackup/rigid-flex.js"));
  const flex1Doc = make4LayerBoard([
    {id: "p1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [30, 0], [30, 40], [0, 40]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [30, 0], [30, 40], [0, 40]]}
  ]);
  const topLayerCopy = {...flex1Doc.stackup.layers.find(l => l.key === "Top")};
  flex1Doc.stackup.substacks = [{id: "flex1", name: "Flex 1L", layers: [topLayerCopy]}];
  flex1Doc.stackup.regions = [
    {id: "r1", name: "Rigid", stack: "main", points: [[0, 0], [30, 0], [30, 40], [0, 40]]},
    {id: "r2", name: "FlexTail", stack: "flex1", points: [[30, 0], [60, 0], [60, 40], [30, 40]]}
  ];
  const noRefRep = RP.evaluateLive(flex1Doc, defs, {
    net: "CLK",
    preview: {layer: "Top", width: 0.2, preview: [{points: [[35, 20], [50, 20]], width: 0.2, layer: "Top", net: "CLK", head: true}], vias: []}
  }, {revision: 1});
  assert.strictEqual(noRefRep.status, "warn");
  assert.strictEqual(noRefRep.issues[0].kind, "no-reference");
  const voidSideDoc = make4LayerBoard([
    {id: "p1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [10, 0], [10, 40], [0, 40]]}
  ]);
  const viaNoRefRep = RP.evaluateLive(voidSideDoc, defs, {
    net: "CLK",
    preview: {
      layer: "Bottom", width: 0.2, end: [25, 20],
      preview: [{points: [[10, 20], [25, 20]], width: 0.2, layer: "Top", net: "CLK", head: false}],
      vias: [{x: 25, y: 20, diameter: 0.6, net: "CLK"}]
    }
  }, {revision: 1});
  assert.strictEqual(viaNoRefRep.status, "warn");
  assert.strictEqual(viaNoRefRep.vias[0].kind, "no-reference");

  // 9d. Unassigned-plane warning & "(plane)" never leaked into missing-via detail when alongside a blocked shared net.
  const unassDoc = {
    id: "pcb-unass", kind: "pcb", outline: [[0, 0], [60, 0], [60, 40], [0, 40]],
    stackup: St.build(["Signal", "Plane", "Plane", "Signal"]),
    items: [{id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]}]
  };
  const unassRep = RP.evaluateLive(unassDoc, defs, {
    net: "SIG",
    preview: {
      layer: "Bottom", width: 0.2,
      preview: [
        {points: [[10, 20], [25, 20]], width: 0.2, layer: "Top", net: "SIG", head: false},
        {points: [[25, 20], [35, 20]], width: 0.2, layer: "Bottom", net: "SIG", head: true}
      ],
      vias: [{x: 25, y: 20, diameter: 0.6, net: "SIG"}]
    }
  }, {revision: 1});
  assert.strictEqual(unassRep.status, "warn");
  assert.strictEqual(unassRep.vias[0].kind, "unassigned-plane");

  const mixedDoc = {
    id: "pcb-mixed", kind: "pcb", outline: [[0, 0], [60, 0], [60, 40], [0, 40]],
    stackup: St.build(["Signal", "Plane", "Signal", "Plane", "Plane", "Signal", "Plane", "Signal"]),
    items: [
      {id: "q3", kind: "polygon", layer: "Inner 3", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
      {id: "q4", kind: "polygon", layer: "Inner 4", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
      {id: "ko", kind: "polygon", layer: "Inner 2", keepout: true, keepoutRestrictions: 1, points: [[20, 15], [30, 15], [30, 25], [20, 25]]}
    ]
  };
  const mixedRep = RP.evaluateLive(mixedDoc, defs, {
    net: "CLK",
    preview: {
      layer: "Inner 5", width: 0.15,
      preview: [
        {points: [[10, 20], [25, 20]], width: 0.15, layer: "Inner 2", net: "CLK", head: false},
        {points: [[25, 20], [35, 20]], width: 0.15, layer: "Inner 5", net: "CLK", head: true}
      ],
      vias: [{x: 25, y: 20, diameter: 0.5, net: "CLK"}]
    }
  }, {revision: 1});
  assert.strictEqual(mixedRep.vias[0].kind, "missing-via");
  assert.ok(mixedRep.vias[0].detail.includes("GND"), "detail should name GND ref net: " + mixedRep.vias[0].detail);
  assert.ok(!mixedRep.vias[0].detail.includes("(plane)"), "detail must never mention raw '(plane)': " + mixedRep.vias[0].detail);

  // 9e. POWER net filter: skipped by default, checked when includePower: true.
  const pwrDoc = make4LayerBoard([
    {id: "p1a", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [15, 0], [15, 40], [0, 40]]},
    {id: "p1b", kind: "polygon", layer: "Inner 1", net: "GND", points: [[25, 0], [60, 0], [60, 40], [25, 40]]}
  ]);
  const pwrLive = {net: "+3V3", preview: {layer: "Top", width: 0.3, preview: [{points: [[5, 20], [35, 20]], width: 0.3, layer: "Top", net: "+3V3", head: true}], vias: []}};
  assert.strictEqual(RP.evaluateLive(pwrDoc, defs, pwrLive, {revision: 1}), null);
  const pwrInc = RP.evaluateLive(pwrDoc, defs, pwrLive, {revision: 1, includePower: true});
  assert.ok(pwrInc && pwrInc.status === "fail" && pwrInc.issues[0].kind === "void");

  // 9f. CPWG (coplanar ground gap g) & etch + rigid-flex substacks in solveZ.
  const rfDoc = make4LayerBoard([
    {id: "p1a", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [35, 0], [35, 40], [0, 40]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]}
  ]);
  rfDoc.stackup = St.preset("4");
  const mainLayers = rfDoc.stackup.layers;
  const flexLayers = mainLayers.map(l => ({...l})).filter(l => l.key !== "Inner 1");
  rfDoc.stackup.substacks = [{id: "flex", name: "Flex", layers: flexLayers}];
  rfDoc.stackup.regions = [
    {id: "r1", name: "Rigid", stack: "main", points: [[0, 0], [30, 0], [30, 40], [0, 40]]},
    {id: "r2", name: "Flex", stack: "flex", points: [[30, 0], [60, 0], [60, 40], [30, 40]]}
  ];
  rfDoc.stackup.impedanceProfiles = [
    {id: "cpwg", name: "CPWG50", type: "cpw", target: 50, tolerance: 5, layers: {Top: {width: 0.2, reference: [null, "Inner 1"], etch: 0.02, ground: 0.15, enabled: true}}}
  ];
  const R = globalThis.WaffleRules, rls = R.create();
  rls.list = rls.list.filter(r => r.type !== "width");
  rls.list.push({id: "w_cpwg", type: "width", name: "CPWG", enabled: true, priority: 1, scope: {kind: "net", value: "RF"}, min: .1, preferred: .2, max: 1, impedanceProfile: "CPWG50"});
  const rfProj = {format: "atrium", version: 1, name: "P", library: [], documents: [rfDoc]};
  R.store(rfDoc, rfProj, rls);
  const rfRep = RP.evaluateLive(rfDoc, defs, {
    net: "RF",
    preview: {layer: "Top", width: 0.2, preview: [{points: [[20, 20], [50, 20]], width: 0.2, layer: "Top", net: "RF", head: true}], vias: []}
  }, {project: rfProj, revision: 1});
  assert.ok(rfRep && rfRep.status === "ok", "flex substack skips Inner 1 and uses Inner 2 without false void over [30..50]: " + JSON.stringify(rfRep));
  const ctxRf = RP.liveContext(rfDoc, defs, {project: rfProj, revision: 1});
  const nomCp = ctxRf.nominalFor("RF", "Top", null);
  assert.ok(nomCp.geom && nomCp.geom.etch > 0 && nomCp.geom.g > 0, "nominalFor should capture etch and coplanar ground g");
  const zCp = ctxRf.solveZ("Top", null, "Inner 1", 0.2, null, nomCp, null);
  const gBase = globalThis.WaffleImpedance.geometry(St.get(rfDoc, defs).layers, "Top", [null, "Inner 1"]);
  const zNoCp = globalThis.WaffleImpedance.solve({...gBase, w: 0.2}).z0;
  assert.ok(zCp != null && Math.abs(zCp - zNoCp) > 0.5, "CPWG/etch solveZ should differ from bare microstrip");

  // 9g. Diff-pair headRefs captures BOTH P and N head tips.
  const dpRefDoc = make4LayerBoard([
    {id: "p1p", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [60, 0], [60, 20.1], [0, 20.1]]},
    {id: "p2p", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]}
  ]);
  const dpRefRep = RP.evaluateLive(dpRefDoc, defs, {
    net: null, pair: {name: "USB", positive: "USB_DP", negative: "USB_DN"},
    preview: {
      layer: "Top", width: 0.18, gap: 0.18,
      preview: [
        {points: [[10, 19.8], [30, 19.8]], width: 0.18, layer: "Top", net: "USB_DP", head: true},
        {points: [[10, 20.5], [30, 20.5]], width: 0.18, layer: "Top", net: "USB_DN", head: true}
      ],
      vias: []
    }
  }, {revision: 1});
  assert.ok(dpRefRep.refs.some(r => r.layer === "Inner 1" && r.status === "ok" && r.net === "GND"), "P head over Inner 1 GND must be recorded");
  assert.ok(dpRefRep.refs.some(r => r.layer === "Inner 1" && r.status === "void"), "N head void over Inner 1 must also be recorded");

  // 9h. Newly dropped through-via at preview.end BEFORE cursor moves still detects layer change immediately.
  const dropDoc = make4LayerBoard([
    {id: "p1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]}
  ]);
  const dropRep = RP.evaluateLive(dropDoc, defs, {
    net: "CLK",
    preview: {
      layer: "Bottom", width: 0.2, end: [25, 20],
      preview: [{points: [[10, 20], [25, 20]], width: 0.2, layer: "Top", net: "CLK", head: false}],
      vias: [{x: 25, y: 20, diameter: 0.6, net: "CLK"}]
    }
  }, {revision: 1});
  assert.strictEqual(dropRep.vias.length, 1, "unstarted destination leg via at preview.end must still be evaluated");
  assert.strictEqual(dropRep.vias[0].from, "Top");
  assert.strictEqual(dropRep.vias[0].to, "Bottom");
  assert.strictEqual(dropRep.vias[0].kind, "missing-via");

  // 9i. 3-layer junction checks all layer pairs; HDI stacked/staggered chain skips internal jog & uses HDI GND refChain.
  const sixDoc = {
    id: "pcb-6l", kind: "pcb", outline: [[0, 0], [60, 0], [60, 40], [0, 40]],
    stackup: St.preset("6"),
    items: [
      {id: "g1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
      {id: "g2", kind: "polygon", layer: "Inner 4", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
      {id: "t3", kind: "track", layer: "Inner 2", width: 0.15, net: "CLK3", points: [[10, 20], [25, 20]]}
    ]
  };
  const threeLayerRep = RP.evaluateLive(sixDoc, defs, {
    net: "CLK3",
    preview: {
      layer: "Bottom", width: 0.15,
      preview: [
        {points: [[10, 20], [25, 20]], width: 0.15, layer: "Top", net: "CLK3", head: false},
        {points: [[25, 20], [40, 20]], width: 0.15, layer: "Bottom", net: "CLK3", head: true}
      ],
      vias: [{x: 25, y: 20, diameter: 0.6, net: "CLK3"}]
    }
  }, {revision: 1});
  assert.strictEqual(threeLayerRep.vias.length, 3, "3 touched layers (Top, Inner 2, Bottom) should check all 3 layer pairs");

  // HDI staggered signal chain Top->Inner2 + Inner2->Bottom joined by jog on Inner2, stitched by blind GND refChain Top/Inner1 -> Inner4.
  sixDoc.items.push(
    {id: "rv1", kind: "via", net: "GND", x: 25.6, y: 20, diameter: .4, drill: .2, fromLayer: "Top", toLayer: "Inner 2"},
    {id: "rv2", kind: "via", net: "GND", x: 25.6, y: 20, diameter: .4, drill: .2, fromLayer: "Inner 2", toLayer: "Inner 4"}
  );
  const hdiRep = RP.evaluateLive(sixDoc, defs, {
    net: "HDI_SIG",
    preview: {
      layer: "Bottom", width: 0.15,
      preview: [
        {points: [[10, 20], [25, 20]], width: 0.15, layer: "Top", net: "HDI_SIG", head: false},
        {points: [[25, 20], [26.2, 20]], width: 0.15, layer: "Inner 2", net: "HDI_SIG", head: false},
        {points: [[26.2, 20], [38, 20]], width: 0.15, layer: "Bottom", net: "HDI_SIG", head: true}
      ],
      vias: [
        {id: "sv1", x: 25, y: 20, diameter: 0.4, net: "HDI_SIG", fromLayer: "Top", toLayer: "Inner 2"},
        {id: "sv2", x: 26.2, y: 20, diameter: 0.4, net: "HDI_SIG", fromLayer: "Inner 2", toLayer: "Bottom"}
      ]
    }
  }, {revision: 2});
  assert.strictEqual(hdiRep.vias.length, 1, "staggered HDI signal chain should be checked once from Top -> Bottom, skipping internal Inner 2 jog");
  assert.strictEqual(hdiRep.vias[0].from, "Top");
  assert.strictEqual(hdiRep.vias[0].to, "Bottom");
  assert.ok(hdiRep.vias[0].chain && hdiRep.vias[0].chain.kind === "staggered");
  assert.strictEqual(hdiRep.vias[0].kind, "via", "blind/buried GND refChain should satisfy layer change");
  assert.ok(hdiRep.vias[0].byChain && hdiRep.vias[0].byChain.vias.length === 2);
}

// 10. drawLive uses canonical SI colors; attach / setLive / placeSuggestedVia / renderer memoization & segCache.
{
  // 10a. drawLive color check
  const colorsSeen = [];
  const mockCtx = {
    save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, arc() {},
    setLineDash() {}, stroke() {}, fill() {},
    set strokeStyle(v) { colorsSeen.push(v); },
    set fillStyle(v) { colorsSeen.push(v); },
    set lineWidth(_) {}, set globalAlpha(_) {}
  };
  RP.drawLive(mockCtx, {
    issues: [
      {kind: "void", severity: "fail", a: [0, 0], b: [5, 0], at: [2.5, 0]},
      {kind: "partial", severity: "warn", a: [5, 0], b: [10, 0], at: [7.5, 0]},
      {kind: "split-crossing", severity: "fail", at: [10, 0]}
    ],
    vias: [
      {status: "ok", at: [12, 0], byAt: [12.5, 0]},
      {status: "fail", at: [15, 0], fix: {at: [15.8, 0], diameter: 0.6}}
    ]
  }, {scale: 10});
  assert.ok(colorsSeen.includes("#e5484d"), "drawLive should use canonical void/ret red #e5484d: " + colorsSeen);
  assert.ok(colorsSeen.includes("#e6a417"), "drawLive should use canonical partial amber #e6a417: " + colorsSeen);
  assert.ok(colorsSeen.includes("#a970ff"), "drawLive should use canonical split purple #a970ff: " + colorsSeen);
  assert.ok(colorsSeen.includes("#2fb35a"), "drawLive should use canonical retOk green #2fb35a: " + colorsSeen);

  // 10b. attach + pref sync + renderer memoization + placeSuggestedVia
  const doc = make4LayerBoard([
    {id: "p1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
    {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]}
  ]);
  const sharedPreview = {
    layer: "Bottom", width: 0.2,
    preview: [
      {points: [[10, 20], [25, 20]], width: 0.2, layer: "Top", net: "CLK", head: false},
      {points: [[25, 20], [35, 20]], width: 0.2, layer: "Bottom", net: "CLK", head: true}
    ],
    vias: [{x: 25, y: 20, diameter: 0.6, drill: 0.3, net: "CLK"}]
  };
  let rev = 1, allowEdit = true, invalidated = 0, refreshed = 0, lastInfo = "", checked = null;
  let routeState = {preview: sharedPreview, net: "CLK", pair: null};
  const fakeWorld = {scene: {gen: 1}}, actions = new Map(), renderers = [], prefListeners = new Set();
  const prevPrefs = globalThis.WafflePrefs, prevPref = globalThis.WafflePref, prevNavC = globalThis.WaffleNavCommon, prevRouter = globalThis.WaffleRouter, prevRF = globalThis.WaffleRouteFeel;
  let prefVal = true, updateWorldCalls = 0, rfCalls = [];
  globalThis.WafflePref = {get: (k, d) => k === "routing.liveReturnPath" ? prefVal : d, set: (k, v) => { if (k === "routing.liveReturnPath") prefVal = v; }};
  globalThis.WafflePrefs = {
    get: k => k === "routing.liveReturnPath" ? prefVal : undefined,
    set: (k, v) => { if (k === "routing.liveReturnPath") { prefVal = v; for (const fn of prefListeners) fn({key: k, value: v}); } },
    on: (k, fn) => { if (k === "routing.liveReturnPath") prefListeners.add(fn); return () => prefListeners.delete(fn); }
  };
  globalThis.WaffleNavCommon = {setChecked: (id, v) => { if (id === "return-path-live") checked = v; }};
  globalThis.WaffleRouter = {updateWorld: (w, chg) => { updateWorldCalls++; if (w.scene) w.scene.gen++; assert.strictEqual(w, fakeWorld); assert.strictEqual(chg.add.length, 1); }};
  globalThis.WaffleRouteFeel = {returnPath: rp => rfCalls.push(rp)};
  let unit = "mil";
  const mockHost = {
    doc: () => doc, defs: () => defs, project: () => null, revision: () => rev, units: () => unit,
    liveRoute: () => routeState,
    routeSessionNow: () => ({world: fakeWorld}),
    routeTool: () => ({refresh: () => { refreshed++; }}),
    invalidate: () => { invalidated++; },
    info: m => { lastInfo = m; },
    registerAction: (a, fn) => actions.set(a, fn),
    addRenderer: fn => renderers.push(fn),
    edit: (fn, label, touched) => {
      if (!allowEdit) return false;
      mockHost.lastEditLabel = label;
      fn();
      mockHost.lastTouched = touched?.();
      rev++;
      return true;
    }
  };
  try {
    RP.attach(mockHost);
    assert.ok(actions.has("return-path-live") && actions.has("return-path-stitch"));
    assert.strictEqual(renderers.length, 1);

    // First frame evaluates, second frame with identical preview uses lastEval memoization without repeating cuts.
    const o1 = renderers[0](doc, {active: true});
    const firstReport = RP.lastLive();
    assert.ok(o1 && firstReport && firstReport.suggestedVia);
    const o2 = renderers[0](doc, {active: true});
    assert.strictEqual(RP.lastLive(), firstReport, "identical routePreview ref must return memoized evaluation object");
    assert.ok(o2);

    // Inactive split-pane render must return null immediately without clearing lastLive, lastEval memoization, or RF.returnPath.
    const rfLenBeforeInactive = rfCalls.length;
    const oInactive = renderers[0](doc, {active: false});
    assert.strictEqual(oInactive, null, "inactive split-pane render must return null");
    assert.strictEqual(RP.lastLive(), firstReport, "inactive split-pane render must preserve lastLive");
    assert.strictEqual(rfCalls.length, rfLenBeforeInactive, "inactive split-pane render must not call RF.returnPath(null)");
    const o3 = renderers[0](doc, {active: true});
    assert.strictEqual(RP.lastLive(), firstReport, "inactive split-pane render must preserve lastEval memoization");
    assert.ok(o3);

    // Switching active pane to a non-PCB document clears lastLive and notifies RF.returnPath(null), then active PCB restores.
    assert.strictEqual(renderers[0]({kind: "schematic", items: []}, {active: true}), null);
    assert.strictEqual(RP.lastLive(), null);
    assert.strictEqual(rfCalls[rfCalls.length - 1], null);
    assert.ok(renderers[0](doc, {active: true}) && RP.lastLive());

    // Refused edit must return null without mutating doc.items or calling updateWorld/invalidate.
    allowEdit = false;
    const beforeLen = doc.items.length, beforeInv = invalidated, beforeRef = refreshed;
    assert.strictEqual(RP.placeSuggestedVia(mockHost), null);
    assert.strictEqual(doc.items.length, beforeLen);
    assert.strictEqual(updateWorldCalls, 0);
    assert.strictEqual(invalidated, beforeInv);

    // Accepted edit places layer="Multi" via, sets undo label & touched, updates world & bumps gen, calls refresh & formats mil.
    allowEdit = true;
    const placed = RP.placeSuggestedVia(mockHost);
    assert.ok(placed && placed.kind === "via" && placed.layer === "Multi");
    assert.strictEqual(mockHost.lastEditLabel, "Add GND stitching via");
    assert.deepStrictEqual(mockHost.lastTouched, [placed]);
    assert.strictEqual(updateWorldCalls, 1);
    assert.strictEqual(fakeWorld.scene.gen, 2);
    assert.strictEqual(refreshed, beforeRef + 1);
    assert.strictEqual(invalidated, beforeInv + 1);
    assert.ok(lastInfo.includes("mil"), "placeSuggestedVia info should use host units (mil): " + lastInfo);

    // Re-evaluating anchored segments caches static legs in ctx.segCache across head moves.
    const anchorLive = {
      net: "CLK2",
      preview: {
        layer: "Top", width: 0.2,
        preview: [
          {points: [[5, 20], [10, 20], [15, 20]], width: 0.2, layer: "Top", net: "CLK2", head: false},
          {points: [[15, 20], [20, 20]], width: 0.2, layer: "Top", net: "CLK2", head: true}
        ],
        vias: []
      }
    };
    RP.evaluateLive(doc, defs, anchorLive, {revision: rev});
    const ctxSeg = RP.liveContext(doc, defs, {revision: rev});
    assert.strictEqual(ctxSeg.segCache.size, 2, "two non-head segments should be cached in ctx.segCache");

    // External WafflePrefs.set & return-path-live action sync menu checkmark & clear live overlay.
    globalThis.WafflePrefs.set("routing.liveReturnPath", false);
    assert.strictEqual(checked, false);
    assert.strictEqual(RP.lastLive(), null);
    assert.strictEqual(rfCalls[rfCalls.length - 1], null);
    actions.get("return-path-live")();
    assert.strictEqual(RP.live(), true);
    assert.strictEqual(checked, true);

    // When WafflePref delegates to WafflePrefs (like theme.js), setLive must not double-sync UI.
    let checkCalls = 0, invCalls = 0;
    const prevCheckFn = globalThis.WaffleNavCommon.setChecked;
    const prevInvFn = mockHost.invalidate;
    globalThis.WafflePref = {
      get: (k, d) => { const v = globalThis.WafflePrefs.get(k); return v === undefined ? d : v; },
      set: (k, v) => globalThis.WafflePrefs.set(k, v)
    };
    globalThis.WaffleNavCommon.setChecked = (id, v) => { if (id === "return-path-live") { checked = v; checkCalls++; } };
    mockHost.invalidate = () => { invCalls++; };
    try {
      RP.setLive(false);
      assert.strictEqual(checkCalls, 1, "setLive should update checkmark once when WafflePrefs fires offPref");
      assert.strictEqual(invCalls, 1, "setLive should invalidate host once when WafflePrefs fires offPref");
    } finally {
      globalThis.WaffleNavCommon.setChecked = prevCheckFn;
      mockHost.invalidate = prevInvFn;
    }
  } finally {
    globalThis.WafflePrefs = prevPrefs;
    globalThis.WafflePref = prevPref;
    globalThis.WaffleNavCommon = prevNavC;
    globalThis.WaffleRouter = prevRouter;
    globalThis.WaffleRouteFeel = prevRF;
    RP.setLive(true);
    RP.attach(null);
  }
}

// 11 & 12 (Async microtask checks for JSC & Node): WaffleRouteFeel.returnPath + prefs.js live toggle.
globalThis.__testDone = (async () => {
  const prevDoc = globalThis.document, prevHost = globalThis.WaffleNavHost, prevPrefs = globalThis.WafflePrefs, prevPref = globalThis.WafflePref, prevNavC = globalThis.WaffleNavCommon, prevLazy = globalThis.WaffleLazy;
  try {
    // Prepare lightweight DOM mock for WaffleRouteFeel.
    const byId = new Map();
    const makeEl = (tag, id = "") => {
      const el = {
        tagName: tag.toUpperCase(), id, className: "", hidden: false, textContent: "", title: "",
        dataset: {}, style: {}, children: [],
        setAttribute(k, v) { if (k === "id") { el.id = v; byId.set(v, el); } else el["attr:" + k] = v; },
        getAttribute(k) { return k === "id" ? el.id : el["attr:" + k]; },
        classList: {add: (...c) => { el.className = [...new Set([...el.className.split(/\s+/).filter(Boolean), ...c])].join(" "); }},
        append(...nodes) { for (const n of nodes) if (n && typeof n === "object") el.children.push(n); },
        after(node) { if (node?.id) byId.set(node.id, node); },
        querySelector(sel) {
          if (sel.startsWith(".")) return el.children.find(c => (c.className || "").split(/\s+/).includes(sel.slice(1))) || null;
          return el.children.find(c => c.tagName.toLowerCase() === sel.toLowerCase()) || null;
        }
      };
      if (id) byId.set(id, el);
      return el;
    };
    const statusEl = makeEl("div", "status");
    const toolValEl = makeEl("span", "tool-value");
    let rfUnit = "mm", redrawCount = 0, lazyNeeded = [];
    globalThis.document = {
      documentElement: {getAttribute: k => k === "data-motion" ? "off" : null},
      getElementById: id => byId.get(id) || null,
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener: () => {},
      createElement: tag => makeEl(tag),
      createElementNS: (_ns, tag) => makeEl(tag)
    };
    globalThis.WaffleNavHost = {
      doc: () => make4LayerBoard(), defs: () => defs, revision: () => 1, units: () => rfUnit,
      view: () => ({scale: () => 10}), redrawOverlay: () => { redrawCount++; }, redraw: () => { redrawCount++; }
    };
    require(path.join(APP, "packages/pcb-editing/pcb-appearance.js"));
    require(path.join(APP, "packages/pcb-routing/route-feel.js"));
    const RF = globalThis.WaffleRouteFeel;

    const basePreview = {preview: [{points: [[0, 0], [10, 0]], width: 0.2, layer: "Top", head: true}], vias: [], pushed: [], hidden: [], corner: "45", modeName: "Walkaround"};
    // 11a. Inside frame() -> returnPath(): chip updates synchronously & no redundant kick() scheduled.
    RF.frame(basePreview, true);
    const rBefore = redrawCount;
    RF.returnPath({summary: "Missing GND stitch via (Top→Bottom)", chip: "No GND return via", tone: "fail", suggestedVia: {kind: "via", net: "GND", at: [25.1, 20.2], from: "Top", to: "Bottom", diameter: 0.6}});
    const chipEl = byId.get("route-feel-chip");
    const btnEl = byId.get("route-stitch-offer");
    assert.ok(chipEl && chipEl.querySelector(".route-feel-text").textContent.includes("No GND return via"), "chip updated synchronously inside returnPath");
    assert.ok(btnEl && !btnEl.hidden, "stitch button created and visible");
    assert.strictEqual(btnEl.className, "route-stitch-offer status-action", "must use status-action instead of route-pair-offer");
    assert.strictEqual(btnEl.textContent, "Add GND stitch via");
    assert.ok(btnEl.title.includes("25.1 mm, 20.2 mm"), "title should include formatted coordinates: " + btnEl.title);

    await Promise.resolve();
    await Promise.resolve();
    assert.strictEqual(redrawCount, rBefore, "returnPath inside frame must not schedule redundant redraw");

    // 11b. Moving only suggestedVia.at outside frame updates .title cleanly without scheduling canvas redraw.
    RF.returnPath({summary: "Missing GND stitch via (Top→Bottom)", chip: "No GND return via", tone: "fail", suggestedVia: {kind: "via", net: "GND", at: [27.5, 22.0], from: "Top", to: "Bottom", diameter: 0.6}});
    await Promise.resolve();
    assert.ok(btnEl.title.includes("27.5 mm, 22 mm"), "title must update when coordinates move even if textContent matches: " + btnEl.title);
    assert.strictEqual(redrawCount, rBefore, "coordinate-only change with same tip must not redraw canvas");

    // 11c. Switching to new tip outside frame DOES schedule 1 redraw, paint() draws tipRows, and ending session hides chip & offer.
    RF.returnPath({summary: "Plane split GND→3V3", chip: "Split GND→3V3", tone: "fail", suggestedVia: null});
    assert.strictEqual(btnEl.hidden, true);
    await Promise.resolve();
    assert.strictEqual(redrawCount, rBefore + 1, "tip change outside frame must schedule redraw");
    const drawnTexts = [];
    const tipCtx = {
      canvas: {width: 800, height: 600},
      save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, arc() {}, stroke() {}, fill() {}, rect() {}, roundRect() {},
      setTransform() {}, setLineDash() {}, measureText: s => ({width: s.length * 6}),
      fillText(s) { drawnTexts.push(s); }
    };
    RF.paint(tipCtx, {}, {scale: 10, dpr: 1, worldToScreen: p => [p[0] * 10 + 100, p[1] * 10 + 100]});
    assert.ok(drawnTexts.some(t => t.includes("Plane split GND→3V3")), "paintTip should render return-path summary row: " + drawnTexts);
    // 11d. Split-pane inactive pass after RF.paint (inFrame === false) must not clear RF.returnPath or trigger redraw loop.
    const splitRenderers = [];
    const splitDoc = make4LayerBoard([
      {id: "p1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
      {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]}
    ]);
    const splitRoute = {
      net: "CLK",
      preview: {
        layer: "Bottom", width: 0.2,
        preview: [
          {points: [[10, 20], [25, 20]], width: 0.2, layer: "Top", net: "CLK", head: false},
          {points: [[25, 20], [35, 20]], width: 0.2, layer: "Bottom", net: "CLK", head: true}
        ],
        vias: [{x: 25, y: 20, diameter: 0.6, drill: 0.3, net: "CLK"}]
      }
    };
    const splitHost = {
      doc: () => splitDoc, defs: () => defs, project: () => null, revision: () => 1, units: () => "mm",
      liveRoute: () => splitRoute, invalidate: () => {}, info: () => {},
      registerAction: () => {}, addRenderer: fn => splitRenderers.push(fn)
    };
    RP.attach(splitHost);
    RF.frame(splitRoute.preview, true);
    assert.ok(splitRenderers[0](splitDoc, {active: true}));
    RF.paint(tipCtx, {}, {scale: 10, dpr: 1, worldToScreen: p => [p[0] * 10 + 100, p[1] * 10 + 100]});
    const redrawsBeforeSplit = redrawCount;
    assert.strictEqual(splitRenderers[0](splitDoc, {active: false}), null);
    await Promise.resolve();
    assert.ok(RF.debug().returnPath && RF.debug().returnPath.suggestedVia, "split-pane inactive render must preserve RF returnPath offer");
    assert.strictEqual(redrawCount, redrawsBeforeSplit, "split-pane inactive render must not trigger redrawOverlay loop");
    RP.attach(null);

    RF.frame(null, false);
    assert.strictEqual(chipEl.hidden, true);
    assert.strictEqual(btnEl.hidden, true);

    // 12. prefs.js LIVE forwarding & WaffleRouteFeel lazy-load trigger for routing.liveReturnPath.
    delete globalThis.document;
    const setPrefCalls = [];
    globalThis.WaffleNavCommon = {setChecked: () => {}, menuItem: () => {}, icon: () => ({})};
    globalThis.WaffleNavHost = {
      doc: () => make4LayerBoard(), defs: () => defs, revision: () => 1, units: () => "mm",
      view: () => ({scale: () => 10}), redrawOverlay: () => {},
      setPref: (k, v) => { setPrefCalls.push([k, v]); return true; },
      redraw: () => {}, folderProject: () => null
    };
    globalThis.WaffleLazy = {
      register: () => {},
      need: name => { lazyNeeded.push(name); return Promise.resolve(); }
    };
    require(path.join(APP, "shell/prefs-theme-i18n/prefs.js"));
    assert.strictEqual(globalThis.WafflePrefs.DEFAULTS["routing.liveReturnPath"], true);
    assert.deepStrictEqual(globalThis.WafflePrefs.READERS["routing.liveReturnPath"], ["packages/pcb-routing/route-feel.js", "packages/si/return-path.js"]);
    globalThis.WafflePrefs.set("routing.liveReturnPath", false);
    assert.deepStrictEqual(setPrefCalls[setPrefCalls.length - 1], ["routing.liveReturnPath", false], "prefs.js must forward routing.liveReturnPath=false via LIVE host.setPref");
    globalThis.WafflePrefs.set("routing.liveReturnPath", true);
    assert.deepStrictEqual(setPrefCalls[setPrefCalls.length - 1], ["routing.liveReturnPath", true], "prefs.js must forward routing.liveReturnPath=true via LIVE host.setPref");

    const savedRP = globalThis.WaffleReturnPath;
    try {
      delete globalThis.WaffleReturnPath;
      lazyNeeded.length = 0;
      RF.frame(basePreview, true);
      assert.ok(lazyNeeded.includes("WaffleReturnPath"), "starting route with liveReturnPath enabled should lazy-load WaffleReturnPath");
      RF.frame(null, false);
      globalThis.WafflePrefs.set("routing.liveReturnPath", false);
      lazyNeeded.length = 0;
      RF.frame(basePreview, true);
      assert.strictEqual(lazyNeeded.includes("WaffleReturnPath"), false, "starting route with liveReturnPath disabled must not lazy-load WaffleReturnPath");
      RF.frame(null, false);
    } finally {
      globalThis.WaffleReturnPath = savedRP;
      globalThis.WafflePrefs.set("routing.liveReturnPath", true);
    }
  } finally {
    globalThis.document = prevDoc;
    globalThis.WaffleNavHost = prevHost;
    globalThis.WafflePrefs = prevPrefs;
    globalThis.WafflePref = prevPref;
    globalThis.WaffleNavCommon = prevNavC;
    globalThis.WaffleLazy = prevLazy;
  }
  // 13. Regression tests (R3 Item 8): 1-/2-arc boardShape without doc.outline, fresh boardShape skips BS.flatten,
  //     shared-plane short-circuit before holesNear, WaffleSI.segmentSpans/classifyReturn, and liveContext/WafflePref cleanup.
  {
    const BS = globalThis.WaffleBoardShape;
    const SI = globalThis.WaffleSI;
    const gndPlanes = [
      {id: "p1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
      {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]}
    ];
    const viaLive = {
      net: "SIG",
      preview: {
        layer: "Bottom", width: 0.2,
        preview: [
          {points: [[15, 20], [25, 20]], width: 0.2, layer: "Top", net: "SIG", head: false},
          {points: [[25, 20], [35, 20]], width: 0.2, layer: "Bottom", net: "SIG", head: true}
        ],
        vias: [{x: 25, y: 20, diameter: 0.6, drill: 0.3, net: "SIG"}]
      }
    };

    // 13a. 1-arc circular & 2-arc contours without doc.outline constrain suggestedVia.
    const smallCircleDoc = make4LayerBoard([...gndPlanes]);
    smallCircleDoc.outline = [];
    smallCircleDoc.boardShape = {version: 1, contour: [BS.arc([25, 20], 0.5, 0, 360, true)]};
    assert.strictEqual(RP.evaluateLive(smallCircleDoc, defs, viaLive, {revision: 1}).suggestedVia, null,
      "0.5 mm 1-arc boardShape without doc.outline must reject out-of-board suggestedVia");

    const largeCircleDoc = make4LayerBoard([...gndPlanes]);
    delete largeCircleDoc.outline;
    largeCircleDoc.boardShape = {version: 1, contour: [BS.arc([25, 20], 2.0, 0, 360, true)]};
    const largeCircleRep = RP.evaluateLive(largeCircleDoc, defs, viaLive, {revision: 1});
    assert.ok(largeCircleRep.suggestedVia, "2.0 mm 1-arc boardShape without doc.outline should place via inside circle");
    assert.ok(Math.hypot(largeCircleRep.suggestedVia.at[0] - 25, largeCircleRep.suggestedVia.at[1] - 20) <= 2.0 + 1e-6);

    const twoArcDoc = make4LayerBoard([...gndPlanes]);
    twoArcDoc.outline = [];
    twoArcDoc.boardShape = {version: 1, contour: [BS.arc([25, 20], 0.5, 0, 180, true), BS.arc([25, 20], 0.5, 180, 360, true)]};
    assert.strictEqual(RP.evaluateLive(twoArcDoc, defs, viaLive, {revision: 1}).suggestedVia, null,
      "0.5 mm 2-arc boardShape without doc.outline must reject out-of-board suggestedVia");

    // 13b. Fresh boardShape reuses doc.outline + BS.holes() without calling BS.flatten(); stale boardShape keeps doc.outline.
    const freshDoc = make4LayerBoard([...gndPlanes]);
    freshDoc.outline = [[0, 0], [25.5, 0], [25.5, 40], [0, 40]];
    freshDoc.boardShape = {
      version: 1,
      contour: [BS.line([0, 0], [25.5, 0]), BS.line([25.5, 0], [25.5, 40]), BS.line([25.5, 40], [0, 40]), BS.line([0, 40], [0, 0])],
      cutouts: [[BS.line([20, 19.6], [25.2, 19.6]), BS.line([25.2, 19.6], [25.2, 20.4]), BS.line([25.2, 20.4], [20, 20.4]), BS.line([20, 20.4], [20, 19.6])]],
      sig: BS.signature(freshDoc.outline)
    };
    const origFlatten = BS.flatten, origHoles = BS.holes;
    let flattenCalls = 0, holesCalls = 0;
    BS.flatten = (...a) => { flattenCalls++; return origFlatten(...a); };
    BS.holes = (...a) => { holesCalls++; return origHoles(...a); };
    try {
      for (let r = 1; r <= 3; r++) {
        const rep = RP.evaluateLive(freshDoc, defs, viaLive, {revision: r});
        assert.ok(rep.suggestedVia && rep.suggestedVia.at[0] <= 25.5);
        assert.ok(!(rep.suggestedVia.at[0] >= 20 && rep.suggestedVia.at[0] <= 25.2 && rep.suggestedVia.at[1] >= 19.6 && rep.suggestedVia.at[1] <= 20.4));
      }
      assert.strictEqual(flattenCalls, 0, "fresh boardShape must not invoke BS.flatten across evaluateLive frames");
      assert.ok(holesCalls >= 3, "fresh boardShape should query cached BS.holes");

      const staleDoc = make4LayerBoard([...gndPlanes]);
      staleDoc.outline = [[0, 0], [25.5, 0], [25.5, 40], [0, 40]];
      staleDoc.boardShape = {
        version: 1,
        contour: [BS.line([0, 0], [60, 0]), BS.line([60, 0], [60, 40]), BS.line([60, 40], [0, 40]), BS.line([0, 40], [0, 0])],
        sig: "stale"
      };
      const staleRep = RP.evaluateLive(staleDoc, defs, viaLive, {revision: 1});
      assert.ok(staleRep.suggestedVia && staleRep.suggestedVia.at[0] <= 25.5, "stale boardShape must fall back to current doc.outline");
      assert.strictEqual(flattenCalls, 0, "stale boardShape with valid doc.outline must not call BS.flatten");
    } finally {
      BS.flatten = origFlatten;
      BS.holes = origHoles;
    }

    // 13c. Shared-plane short-circuit before holesNear (WaffleSI.classifyReturn + RP.evaluateLive) + WaffleSI.segmentSpans.
    const sharedDoc = {
      id: "pcb-shared-sc", kind: "pcb", outline: [[0, 0], [60, 0], [60, 40], [0, 40]],
      stackup: St.build(["Signal", "Plane", "Signal", "Plane", "Signal"]),
      items: [
        {id: "p1", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
        {id: "p3", kind: "polygon", layer: "Inner 3", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]},
        {id: "gv", kind: "via", net: "GND", x: 25.4, y: 20, diameter: 0.6, drill: 0.3, layer: "Multi"}
      ]
    };
    const sharedCtx = RP.liveContext(sharedDoc, defs, {revision: 1});
    assert.strictEqual("holesByNet" in sharedCtx, false, "liveContext must not expose dead holesByNet");
    assert.strictEqual("layerIdx" in sharedCtx, false, "liveContext must not expose dead layerIdx");
    let holesNearCalls = 0;
    const origHolesNear = sharedCtx.holesNear;
    sharedCtx.holesNear = (...a) => { holesNearCalls++; return origHolesNear(...a); };
    try {
      const cls = SI.classifyReturn(sharedCtx, [25, 20],
        [{layer: "Inner 1", net: "GND"}],
        [{layer: "Inner 1", net: "GND"}, {layer: "Inner 2", net: "GND"}],
        {returnRadius: 1, capRadius: 5});
      assert.strictEqual(cls.status, "ok");
      assert.strictEqual(cls.kind, "shared");
      assert.strictEqual(cls.shared.layer, "Inner 1");
      assert.strictEqual(holesNearCalls, 0, "classifyReturn must short-circuit shared planes before holesNear");

      const sharedRep = RP.evaluateLive(sharedDoc, defs, {
        net: "CLK",
        preview: {
          layer: "Inner 2", width: 0.2,
          preview: [
            {points: [[10, 20], [25, 20]], width: 0.2, layer: "Top", net: "CLK", head: false},
            {points: [[25, 20], [35, 20]], width: 0.2, layer: "Inner 2", net: "CLK", head: true}
          ],
          vias: [{x: 25, y: 20, diameter: 0.6, drill: 0.3, net: "CLK", fromLayer: "Top", toLayer: "Inner 2"}]
        }
      }, {revision: 1});
      assert.strictEqual(sharedRep.status, "ok");
      assert.strictEqual(sharedRep.vias[0].kind, "shared");
      assert.strictEqual(holesNearCalls, 0, "evaluateLive must not query holesNear when layers share a reference plane");
    } finally {
      sharedCtx.holesNear = origHolesNear;
    }

    // Verify WaffleSI.segmentSpans produces split.other, partial, void, and ok spans identically for SI & live.
    const spanDoc = make4LayerBoard([
      {id: "pl", kind: "polygon", layer: "Inner 1", net: "GND", points: [[0, 0], [15, 0], [15, 20], [0, 20]]},
      {id: "pr", kind: "polygon", layer: "Inner 1", net: "3V3", points: [[0, 20], [15, 20], [15, 40], [0, 40]]},
      {id: "p2", kind: "polygon", layer: "Inner 2", net: "GND", points: [[0, 0], [60, 0], [60, 40], [0, 40]]}
    ]);
    const spanCtx = RP.liveContext(spanDoc, defs, {revision: 1});
    const spans = SI.segmentSpans(spanCtx, [5, 19.95], [25, 19.95], 0.2, null, "Inner 1");
    assert.strictEqual(spans[0].down.status, "split");
    assert.strictEqual(spans[0].down.net, "GND");
    assert.strictEqual(spans[0].down.other, "3V3");
    assert.strictEqual(spans[spans.length - 1].down.status, "void");

    // 13d. WafflePref-only mode (without WafflePrefs) works for RP.live() / RP.setLive().
    let soloVal = true;
    const savedPref = globalThis.WafflePref, savedPrefs = globalThis.WafflePrefs;
    delete globalThis.WafflePrefs;
    globalThis.WafflePref = {get: (k, d) => k === "routing.liveReturnPath" ? soloVal : d, set: (k, v) => { if (k === "routing.liveReturnPath") soloVal = v; }};
    try {
      assert.strictEqual(RP.live(), true);
      RP.setLive(false);
      assert.strictEqual(RP.live(), false);
      RP.setLive(true);
      assert.strictEqual(RP.live(), true);
    } finally {
      globalThis.WafflePref = savedPref;
      globalThis.WafflePrefs = savedPrefs;
    }
  }

  console.log("live-return-path tests passed");
})();
globalThis.__testDone.catch(error => {
  console.error(error && (error.stack || error));
  if (typeof process !== "undefined") process.exitCode = 1;
});
