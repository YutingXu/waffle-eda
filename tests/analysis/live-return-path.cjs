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

console.log("live-return-path tests passed");
