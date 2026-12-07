"use strict";
// Dual-side backdrilling and Backdrill Pairs table tests across ViaStack,
// ViaStubs, Stackup, GeometryMaterial, FabOutputs, View3D and Model mirroring.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of [
  "geometry", "resolved-geometry-curves", "model", "pcb-appearance", "spatial",
  "impedance", "stackup-materials", "stackup", "viastack", "via-stubs",
  "board-shape-core", "land-contours", "mask-openings", "geometry-material",
  "view3d-measure-layers"
]) {
  require(appFile(m + ".js"));
}

const A = Waffle, S = WaffleStackup, VS = WaffleViaStack, ST = WaffleViaStubs;
const board8 = () => {
  const doc = A.sheet("pcb", "DualBD");
  doc.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  doc.stackup = S.preset(8); // Top, Inner 1..6, Bottom
  return doc;
};

// 1. Dual-side backdrill helpers, drillSpans, maskOpening, measure, validation & SVG.
{
  const doc = board8();
  const via = {id:"v1", kind:"via", x:10, y:10, diameter:0.6, drill:0.3, layer:"Multi", net:"HS_TX"};
  VS.setBackdrillSide(via, "top", {toLayer:"Inner 2", stubMax:0.08, diameter:0.55});
  assert.equal(via.backdrill.from, "top", "single-side stays compact legacy shape");
  VS.setBackdrillSide(via, "bottom", {toLayer:"Inner 4", stubMax:0.08, diameter:0.6});
  assert.ok(via.backdrill.top && via.backdrill.bottom, "dual-side stores top & bottom");
  assert.equal(VS.backdrillsOf(via).length, 2);

  // Removed copper layers: Top, Inner 1 (from top) and Inner 5, Inner 6, Bottom (from bottom).
  for (const k of ["Top", "Inner 1", "Inner 5", "Inner 6", "Bottom"]) assert.equal(VS.backdrilled(via, k), true, k + " should be removed");
  for (const k of ["Inner 2", "Inner 3", "Inner 4"]) assert.equal(VS.backdrilled(via, k), false, k + " should stay connected");

  const spans = VS.drillSpans(via, doc);
  const bds = spans.filter(s => s.role === "backdrill");
  assert.equal(bds.length, 2);
  assert.equal(bds[0].side, "top"); assert.equal(bds[0].from, "Top"); assert.equal(bds[0].to, "Inner 1"); assert.equal(bds[0].drill, 0.55);
  assert.equal(bds[1].side, "bottom"); assert.equal(bds[1].from, "Inner 5"); assert.equal(bds[1].to, "Bottom"); assert.equal(bds[1].drill, 0.6);

  // Per-side maskOpening picks the matching side's backdrill tool diameter.
  assert.equal(VS.maskOpening(via, "top", 0).land, 0.55);
  assert.equal(VS.maskOpening(via, "bottom", 0).land, 0.6);

  const M = VS.measure(via, doc);
  assert.equal(M.backdrills.length, 2);
  assert.ok(M.effectiveBarrel > 0 && M.effectiveBarrel < M.depth);

  const val = VS.validate(via, doc);
  assert.equal(val.ok, true, val.messages.map(m => m.text).join("; "));

  // Invalid inverted stop layers must be flagged.
  const bad = {...via, backdrill:{top:{toLayer:"Inner 5", stubMax:0.15}, bottom:{toLayer:"Inner 2", stubMax:0.15}}};
  const badVal = VS.validate(bad, doc);
  assert.equal(badVal.ok, false);
  assert.ok(badVal.messages.some(m => m.level === "error" && /cannot be deeper/.test(m.text)));

  // SVG cross-section renders both backdrill legends.
  const svg = VS.section(via, doc);
  assert.ok(svg.includes("from top") && svg.includes("from bottom"));

  // Clearing one side collapses cleanly back to single-side; clearing both deletes backdrill.
  VS.setBackdrillSide(via, "top", null);
  assert.equal(via.backdrill.from, "bottom");
  VS.setBackdrillSide(via, "bottom", null);
  assert.equal(via.backdrill, undefined);
}

// 2. ViaStubs dual-side recommendation and application.
{
  const doc = board8();
  doc.items.push(
    {id:"v1", kind:"via", x:15, y:15, diameter:0.6, drill:0.3, layer:"Multi", net:"SERDES"},
    {id:"t1", kind:"track", points:[[5, 15], [15, 15]], width:0.15, layer:"Inner 2", net:"SERDES"},
    {id:"t2", kind:"track", points:[[15, 15], [25, 15]], width:0.15, layer:"Inner 4", net:"SERDES"}
  );
  const rep1 = ST.report(doc, new Map(), {max:0.2});
  assert.equal(rep1.rows.length, 1);
  assert.equal(rep1.rows[0].status, "over");
  assert.equal(rep1.rows[0].recommend.from, "both");
  assert.equal(rep1.rows[0].recommend.top.toLayer, "Inner 2");
  assert.equal(rep1.rows[0].recommend.bottom.toLayer, "Inner 4");

  ST.setBackdrill(doc.items[0], rep1.rows[0].recommend, 0.15);
  const rep2 = ST.report(doc, new Map(), {max:0.2});
  assert.equal(rep2.rows[0].status, "backdrilled");
  assert.equal(rep2.rows[0].backdrills.length, 2);
  assert.ok(rep2.rows[0].residual <= 0.2);
}

// 3. Backdrill Pairs table in WaffleStackup + layer renumbering + mirroring.
{
  const doc = board8();
  doc.stackup.backdrillPairs = [
    {side:"top", toLayer:"Inner 2", stubMax:0.15, oversize:0.2},
    {side:"bottom", toLayer:"Inner 5", stubMax:0.15, oversize:0.2}
  ];
  const via = {id:"v1", kind:"via", x:10, y:10, diameter:0.6, drill:0.3, layer:"Multi", net:"S1",
    backdrill:{top:{toLayer:"Inner 2", stubMax:0.15}, bottom:{toLayer:"Inner 4", stubMax:0.15}}};
  doc.items.push(via);

  const pairs = S.backdrillPairs(doc, new Map());
  assert.equal(pairs.length, 3, "2 defined + 1 in-use undefined (bottom->Inner 4)");
  const defTop = pairs.find(p => p.side === "top" && p.toLayer === "Inner 2");
  assert.equal(defTop.defined, true);
  assert.equal(defTop.vias, 1);
  assert.deepEqual(defTop.removed, ["Top", "Inner 1"]);
  assert.ok(defTop.depth > 0);
  const undefBot = pairs.find(p => p.side === "bottom" && p.toLayer === "Inner 4");
  assert.equal(undefBot.defined, false);
  assert.equal(undefBot.used, true);

  // Inserting a new copper layer at Top shifts Inner k -> Inner (k+1) on BOTH stackup.backdrillPairs AND via.backdrill!
  const srcLayers = doc.stackup.layers.map(l => S.isCopper(l) ? {...l, source:l.key} : {...l});
  const firstCu = srcLayers.findIndex(S.isCopper);
  srcLayers.splice(firstCu, 0, S.blank("Signal", "New Top"), S.blank("Prepreg"));
  const p = S.plan(doc, new Map(), srcLayers);
  assert.equal(p.ok, true, p.problems?.join("; "));
  S.apply(doc, new Map(), p);
  assert.equal(via.backdrill.top.toLayer, "Inner 3");
  assert.equal(via.backdrill.bottom.toLayer, "Inner 5");
  assert.deepEqual(doc.stackup.backdrillPairs.map(x => x.side + ":" + x.toLayer), ["top:Inner 3", "bottom:Inner 6"]);

  // Mirroring a dual-backdrilled via swaps top<->bottom and mirrors stop layers.
  const mirrored = A.transformItem(via, A.boardTransform([0, 0], [0, 0], 0, true, 7));
  assert.equal(mirrored.backdrill.top.toLayer, "Inner 3");    // old bottom Inner 5 mirrored on 7 inner -> Inner 3
  assert.equal(mirrored.backdrill.bottom.toLayer, "Inner 5"); // old top Inner 3 mirrored on 7 inner -> Inner 5
}

// 4. GeometryMaterial & View3D emit both backdrill bores and trim both barrel ends.
{
  const doc = board8();
  const via = {id:"v1", kind:"via", x:10, y:10, diameter:0.6, drill:0.3, layer:"Multi", net:"S1",
    backdrill:{top:{toLayer:"Inner 2", stubMax:0.15, diameter:0.55}, bottom:{toLayer:"Inner 4", stubMax:0.15, diameter:0.6}}};
  doc.items.push(via);

  // GeometryMaterial bores
  const depths = S.layerDepths(doc.stackup), totalZ = depths.at(-1).end;
  const copper = new Map(depths.filter(d => S.isCopper(d.row)).map(d => [d.row.key, [totalZ - d.end, totalZ - d.z]]));
  const bores = [];
  WaffleGeometryMaterial.collect({
    doc, defs:new Map(), item:via, copper, defaults:{},
    bore:(member, b, meta) => bores.push({member, b, meta}),
    diagnose:() => {}
  });
  const bdBores = bores.filter(x => x.b.operation === "backdrill");
  assert.equal(bdBores.length, 2, "GeometryMaterial must emit both top and bottom backdrill bores");
  assert.deepEqual(bdBores.map(x => x.meta.side).sort(), ["bottom", "top"]);

  // View3DMeasureLayers barrels & backdrills
  const v3 = WaffleView3DMeasureLayers.collectPlatedFeatures({definitions:[]}, doc, {defs:new Map()});
  assert.equal(v3.barrels.length, 1);
  assert.equal(v3.backdrills.length, 2, "View3D must emit both top and bottom backdrill bores");
  assert.ok(v3.barrels[0].z0 > 0.1 && v3.barrels[0].z1 < totalZ - 0.1, "Plated barrel trimmed at both ends");
}

console.log("PASS dual-side backdrilling and Backdrill Pairs table.");
