"use strict";
// Dual-side backdrilling and Backdrill Pairs table tests across ViaStack,
// ViaStubs, Stackup, GeometryMaterial, FabOutputs, View3D and Model mirroring.
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of [
  "geometry", "resolved-geometry-curves", "model", "pcb-appearance", "spatial", "parts",
  "pcb-pours", "pcb-text-rich", "pcb-text", "pcb-draw", "zip", "vectorize", "altium-rules", "rules",
  "impedance", "stackup-materials", "stackup", "viastack", "via-stubs", "rigid-flex",
  "board-shape-core", "board-shape", "land-contours", "mask-openings", "geometry-material",
  "polygon-pour", "autorouter", "fab-outputs", "odb-eda", "view3d-measure-layers",
  "altium-export", "pcb-import"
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

  // View3D extractSnapTargets must trim BOTH top and bottom snap endpoints cleanly.
  const snapsOuter = WaffleView3DMeasureLayers.extractSnapTargets({definitions:[]}, doc, {defs:new Map()});
  assert.ok(!snapsOuter.points.some(pt => pt.kind === "via"), "No stale Top/Bottom snap points remain when inner layers hidden");
  const snaps = WaffleView3DMeasureLayers.extractSnapTargets({definitions:[]}, doc, {defs:new Map(), includeInner:true});
  const viaSnaps = snaps.points.filter(pt => pt.kind === "via");
  assert.ok(viaSnaps.some(pt => pt.layer === "Inner 2" && /Inner 2 stub/.test(pt.label)), "Top snap moves to Inner 2 stub");
  assert.ok(viaSnaps.some(pt => pt.layer === "Inner 4" && /Inner 4 stub/.test(pt.label)), "Bottom snap moves to Inner 4 stub");
  assert.ok(!viaSnaps.some(pt => pt.layer === "Top" || pt.layer === "Bottom"), "No stale Top/Bottom snap points remain after dual-side backdrill");
}

// 5. Validation edge cases, backdrillPairs outer-copper depth, footprint pads & mirrorProblem.
{
  const doc = board8();
  const via = {id:"v1", kind:"via", x:10, y:10, diameter:0.6, drill:0.3, layer:"Multi", net:"S1",
    backdrill:{top:{toLayer:"Inner 2", stubMax:0.15, diameter:0.55}, bottom:{toLayer:"Inner 4", stubMax:0.15, diameter:0.6}}};
  doc.items.push(via);

  // Invalid non-copper stop layer fails validate() rather than silently dropping out.
  const badSilk = VS.validate({...via, backdrill:{from:"top", toLayer:"Top Overlay", stubMax:0.1}}, doc);
  assert.equal(badSilk.ok, false, "non-copper stop layer must fail validation");
  assert.ok(badSilk.messages.some(m => m.level === "error" && m.code === "backdrill"));

  // Dual-side backdrilled via emits only a single capability error when profile disables backdrilling.
  const dis = VS.validate(via, doc, {profile:{name:"NoBD", backdrill:false}});
  assert.equal(dis.messages.filter(m => m.code === "capability").length, 1, "emit single capability error on dual-side via");

  // cleanTemplate rejects backdrill diameter === 0.
  assert.throws(() => VS.cleanTemplate({name:"Bad", diameter:0.6, drill:0.3, backdrill:{from:"top", toLayer:"Inner 2", diameter:0}}), /diameter/);

  // Dual-side backdrills stopping on the SAME inner layer succeed when depths do not overlap.
  const sameStop = {...via, backdrill:{top:{toLayer:"Inner 3", stubMax:0.05}, bottom:{toLayer:"Inner 3", stubMax:0.05}}};
  assert.equal(VS.validate(sameStop, doc).ok, true, "same stop layer allowed when stubs do not overlap");
  assert.ok(VS.backdrillOn(sameStop, "Inner 2") && VS.backdrillOn(sameStop, "Inner 4") && !VS.backdrillOn(sameStop, "Inner 3"));

  // backdrillPairs depth matches VS.measure (excluding outer mask/finish) and scans footprint pads.
  doc.stackup.backdrillPairs = [{side:"top", toLayer:"Inner 2", stubMax:0.15, oversize:0.2}];
  const fpId = "fp-bd";
  const defs = new Map([[fpId, {id:fpId, footprint:{pads:[
    {kind:"via", x:0, y:0, diameter:0.6, drill:0.3, layer:"Multi", backdrill:{from:"bottom", toLayer:"Inner 5", stubMax:0.15}}
  ]}}]]);
  doc.items.push({id:"u1", kind:"part", def:fpId, x:25, y:15, layer:"Top"});
  const bdPairs = S.backdrillPairs(doc, defs);
  const topPair = bdPairs.find(p => p.side === "top" && p.toLayer === "Inner 2");
  assert.equal(topPair.depth, VS.measure(via, doc).backdrills[0].depth, "backdrillPairs depth matches physical outer copper surface");
  assert.ok(bdPairs.some(p => p.side === "bottom" && p.toLayer === "Inner 5" && p.vias === 1), "footprint-embedded backdrilled via counted");

  // mirrorProblem allows asymmetric backdrillPairs when room uses no backdrills, and blocks when used without mirror pair.
  assert.equal(S.mirrorProblem(doc, defs, {layers:["Top", "Bottom"], spans:[], backdrills:[]}), null);
  const asymProblem = S.mirrorProblem(doc, defs, {layers:["Top", "Bottom"], spans:[], backdrills:[{side:"top", toLayer:"Inner 2"}]});
  assert.ok(asymProblem && /backdrill pair/.test(asymProblem), "missing mirror backdrill pair flagged when room uses it");
}

// 6. ViaStubs unreachable blind/buried recommendation guard + standalone fallback without VS.
{
  const doc = board8();
  const blind = {id:"vb", kind:"via", x:10, y:10, diameter:0.6, drill:0.3, fromLayer:"Top", toLayer:"Inner 4", net:"BL"};
  const buried = {id:"vu", kind:"via", x:20, y:10, diameter:0.6, drill:0.3, fromLayer:"Inner 1", toLayer:"Inner 5", net:"BU"};
  doc.items.push(
    blind, buried,
    {id:"tb", kind:"track", points:[[2, 10], [10, 10]], width:0.15, layer:"Top", net:"BL"},
    {id:"tu", kind:"track", points:[[20, 10], [28, 10]], width:0.15, layer:"Inner 2", net:"BU"}
  );
  const rep = ST.report(doc, new Map(), {max:0.1});
  for (const r of rep.rows) assert.equal(r.recommend, null, r.id + " unreachable outer stub must not get backdrill recommendation");

  // Standalone fallback without WaffleViaStack handles dual-side vias and preserves opposite side.
  const savedVS = globalThis.WaffleViaStack;
  try {
    globalThis.WaffleViaStack = undefined;
    const dualVia = {id:"vd", kind:"via", x:30, y:10, diameter:0.6, drill:0.3, layer:"Multi", net:"DU",
      backdrill:{top:{toLayer:"Inner 2", stubMax:0.1}, bottom:{toLayer:"Inner 4", stubMax:0.1}}};
    const d2 = board8();
    d2.items.push(dualVia, {id:"t2", kind:"track", points:[[25, 10], [30, 10]], width:0.15, layer:"Inner 3", net:"DU"});
    const repNoVS = ST.report(d2, new Map(), {max:0.25});
    assert.equal(repNoVS.rows[0].backdrills.length, 2, "ViaStubs standalone fallback reads dual-side backdrills");
    ST.setBackdrill(dualVia, {from:"top", toLayer:"Inner 3", stubMax:0.15});
    assert.equal(dualVia.backdrill.bottom.toLayer, "Inner 4", "standalone setBackdrill preserves opposite side");

    const arrVia = {id:"va", kind:"via", x:32, y:10, diameter:0.6, drill:0.3, layer:"Multi", net:"DU",
      backdrill:[{side:"top", toLayer:"Inner 1", stubMax:0.2}, {side:"bottom", toLayer:"Inner 2", stubMax:0.2}]};
    ST.setBackdrill(arrVia, {from:"top", toLayer:"Inner 3", stubMax:0.15});
    assert.equal(arrVia.backdrill.top.toLayer, "Inner 3", "standalone setBackdrill updates top on array backdrill");
    assert.equal(arrVia.backdrill.bottom.toLayer, "Inner 2", "standalone setBackdrill preserves opposite side on array backdrill");
  } finally {
    globalThis.WaffleViaStack = savedVS;
  }
}

// 7. PolygonPour inner-layer bore clearance & landExtent, RigidFlex DRC, FabOutputs, ODB++ CADNET, Autorouter, Altium round-trip.
{
  const doc = board8();
  const via = {id:"v1", kind:"via", x:20, y:15, diameter:0.55, drill:0.25, layer:"Multi", net:"SIG",
    backdrill:{top:{toLayer:"Inner 3", stubMax:0.15, diameter:0.75}, bottom:{toLayer:"Inner 5", stubMax:0.15, diameter:0.95}}};
  doc.items.push(via);
  const pointInRegs = (x, y, regs) => {
    for (const reg of regs || []) {
      const rs = WafflePolygonPour.rings(reg);
      const pip = r => {let s = false; for (let i = 0, j = (r.length >> 1) - 1; i < r.length >> 1; j = i++) {const x1 = r[2*j], y1 = r[2*j+1], x2 = r[2*i], y2 = r[2*i+1]; if ((y1 > y) !== (y2 > y) && x < x1 + (y - y1) * (x2 - x1) / (y2 - y1)) s = !s;} return s;};
      if (pip(rs[0]) && !rs.slice(1).some(pip)) return true;
    }
    return false;
  };
  // Pours on removed intermediate layers (Inner 1 from top, Inner 6 from bottom) must void the backdrill bore;
  // bottom bore radius is 0.475 + clearance 0.2 = 0.675 (> land radius 0.275 + 0.2 = 0.475).
  for (const l of ["Inner 1", "Inner 6"]) {
    const poly = WafflePolygonPour.make([[5, 5], [35, 5], [35, 25], [5, 25]], {id:"p-" + l, layer:l, net:"GND", removeDeadCopper:false});
    const regs = WafflePolygonPour.pour(doc, null, poly, {clearance:0.2});
    assert.ok(regs.length >= 1, l + " pour generated");
    assert.equal(pointInRegs(20, 15, regs), false, l + " pour must NOT flood across removed backdrill bore");
    if (l === "Inner 6") assert.equal(pointInRegs(20.55, 15, regs), false, "Inner 6 pour clears bottom backdrill bore radius (0.475+0.2)");
  }

  // FabOutputs drill groups contain both BackDrill-top and BackDrill-bottom.
  const proj = Waffle.project("FabDual");
  const fdoc = proj.documents.find(d => d.kind === "pcb");
  fdoc.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
  fdoc.stackup = S.preset(8);
  fdoc.items.push({...via});
  const fm = WaffleFabOutputs.analyse(proj, fdoc);
  const dgroups = WaffleFabOutputs.drillGroups(fm);
  assert.ok(dgroups.some(g => g.backdrill === "top"), "FabOutputs includes top backdrill group");
  assert.ok(dgroups.some(g => g.backdrill === "bottom"), "FabOutputs includes bottom backdrill group");

  // ODB++ CADNET excludes BOTH top and bottom test access on dual-side backdrilled vias.
  const odbEd = WaffleODBData.electrical(
    fm, {layers:[], copper:new Map()},
    {units:"UNITS=MM", raw:([x, y]) => [Math.round(x * 1e6), Math.round(y * 1e6)], local:([x, y]) => [Math.round(x * 1e6), Math.round(y * 1e6)], dimension:n => String(n)},
    {rows:[]}, new Map()
  );
  const primaryHit = fm.drills.find(h => !h.backdrill && h.via);
  odbEd.hole(primaryHit, {number:1}, 0, 1);
  const odbFiles = new Map();
  const odbRes = odbEd.write(odbFiles, "step/");
  assert.equal(odbRes.netPoints, 0, "Dual-side backdrilled via must emit zero accessible Top/Bottom ODB++ CADNET points");

  // RigidFlex flexLayers allows dual-backdrilled via outside flex region's layers, flexVias uses max backdrill bore.
  const rfDoc = board8();
  rfDoc.stackup.substacks = [{id:"flex", name:"Flex", flex:true, layers:S.flexLayers(["Inner 3", "Inner 4"], rfDoc.stackup.layers)}];
  rfDoc.stackup.regions = [
    {id:"r1", name:"Left", stack:"main", points:[[0, 0], [18, 0], [18, 30], [0, 30]]},
    {id:"r2", name:"Flex", stack:"flex", points:[[18, 0], [40, 0], [40, 30], [18, 30]]}
  ];
  rfDoc.stackup.bends = [{id:"b1", name:"Bend1", a:[28, 0], b:[28, 30], angle:90, radius:1, width:1, dynamic:false}];
  rfDoc.items.push({id:"vrf", kind:"via", x:27, y:15, diameter:0.55, drill:0.25, layer:"Multi", net:"S1",
    backdrill:{top:{toLayer:"Inner 3", stubMax:0.1, diameter:0.5}, bottom:{toLayer:"Inner 4", stubMax:0.1, diameter:1.2}}});
  const rfRules = WaffleRules.create();
  const rfRule = rfRules.list.find(r => r.type === "flexVias");
  rfRule.allowInFlex = true; rfRule.bendKeepout = 0.2;
  const rfRes = WaffleRules.drc(rfDoc, new Map(), rfRules, {types:["flexLayers", "flexVias"]});
  assert.equal(rfRes.violations.filter(v => v.type === "flexLayers" && v.id === "vrf").length, 0, "dual-side backdrill keeps ends inside flex region");
  // Bend at x=28 has width=1 -> bend zone x=[27.5..28.5]; center at 27 -> distance to bend zone = 0.5;
  // bottom backdrill bore radius 0.6 > via drill 0.125/land 0.275, so distance 0.5 - 0.6 < 0 triggers bendKeepout!
  assert.ok(rfRes.violations.some(v => v.type === "flexVias" && /Bend1/.test(v.title)), "flexVias bend keepout uses max backdrill radius across both sides");

  // Autorouter eachCopper emits both backdrill holes without failing.
  const arHoles = [];
  WaffleAutorouter.eachCopper(fdoc, new Map(), o => {if (o.kind === "hole") arHoles.push(o);});
  assert.equal(arHoles.length, 2, "Autorouter eachCopper emits top and bottom backdrill hole obstacles");

  // Altium export -> import round-trip preserves dual-side backdrills and plane renumbering + BACKDRILLPAIR*.
  const altDoc = board8();
  altDoc.stackup.layers.find(l => l.key === "Inner 2").type = "Plane";
  altDoc.stackup.layers.find(l => l.key === "Inner 5").type = "Plane";
  altDoc.stackup.backdrillPairs = [
    {side:"top", toLayer:"Inner 2", stubMax:0.12, diameter:0.55},
    {side:"bottom", toLayer:"Inner 5", stubMax:0.14, diameter:0.65}
  ];
  altDoc.items.push({id:"v-rt", kind:"via", x:12, y:12, diameter:0.7, drill:0.3, layer:"Multi", net:"RT",
    backdrill:{top:{toLayer:"Inner 2", stubMax:0.12, diameter:0.55}, bottom:{toLayer:"Inner 5", stubMax:0.14, diameter:0.65}}});
  const altProj = Waffle.project("AltRT");
  const idxPcb = altProj.documents.findIndex(d => d.kind === "pcb");
  altProj.documents[idxPcb] = altDoc;
  const exported = WaffleAltiumExport.exportBoard(altProj, altDoc);
  const imported = WafflePCB.read(exported.name, null, exported.content);
  const rtVia = imported.documents[0].items.find(i => i.kind === "via");
  assert.equal(rtVia.backdrill.top.toLayer, "Inner 2", "Altium round-trip renumbers PLANE1 top backdrill stop layer to Inner 2");
  assert.equal(rtVia.backdrill.bottom.toLayer, "Inner 5", "Altium round-trip renumbers PLANE2 bottom backdrill stop layer to Inner 5");
  assert.equal(imported.documents[0].stackup.backdrillPairs?.length, 2, "Altium round-trip preserves BACKDRILLPAIR*");
}

// 8. Round-2 regressions: backdrillPairs bottom X2 order & worker parity with WaffleViaStack unset.
{
  const doc = board8();
  doc.stackup.backdrillPairs = [
    {side:"top", toLayer:"Inner 3", stubMax:0.15},
    {side:"bottom", toLayer:"Inner 5", stubMax:0.15}
  ];
  const x2Pairs = S.backdrillPairs(doc, new Map());
  assert.equal(x2Pairs.find(p => p.side === "top").fileFunction, "NonPlated,1,3,Blind,Drill");
  assert.equal(x2Pairs.find(p => p.side === "bottom").fileFunction, "NonPlated,8,7,Blind,Drill", "bottom backdrill X2 fileFunction runs outer-to-deepest");

  // Worker parity when WaffleViaStack is not loaded (e.g. altium-export & rigid-flex translator workers).
  const parityDoc = board8();
  const pProj = Waffle.project("WorkerParity");
  pProj.documents[pProj.documents.findIndex(d => d.kind === "pcb")] = parityDoc;
  parityDoc.items.push(
    {id:"v-arr-dup", kind:"via", x:10, y:10, diameter:0.6, drill:0.3, layer:"Multi", net:"S1",
      backdrill:[{side:"top", toLayer:"Inner 2", stubMax:0.15}, {side:"top", toLayer:"SilkTop", stubMax:0.1}]},
    {id:"v-nested-from", kind:"via", x:15, y:10, diameter:0.6, drill:0.3, layer:"Multi", net:"S2",
      backdrill:{top:{from:"bottom", toLayer:"Inner 2", stubMax:0.12}, bottom:{from:"top", toLayer:"Inner 5", stubMax:0.14}}},
    {id:"v-arr-dual", kind:"via", x:20, y:10, diameter:0.6, drill:0.3, layer:"Multi", net:"S3",
      backdrill:[{side:"bottom", toLayer:"Inner 5", stubMax:0.14, diameter:0.65}, {side:"top", toLayer:"Inner 2", stubMax:0.12, diameter:0.55}]}
  );
  const withVSExport = WaffleAltiumExport.exportBoard(pProj, parityDoc).content;
  const withVSView3D = WaffleView3DMeasureLayers.collectPlatedFeatures({definitions:[]}, parityDoc, {defs:new Map()});
  const withVSPairs = S.backdrillPairs(parityDoc, new Map());

  const rfPar = board8();
  rfPar.stackup.substacks = [{id:"flex", name:"Flex", flex:true, layers:S.flexLayers(["Inner 3", "Inner 4"], rfPar.stackup.layers)}];
  rfPar.stackup.regions = [
    {id:"r1", name:"Left", stack:"main", points:[[0, 0], [18, 0], [18, 30], [0, 30]]},
    {id:"r2", name:"Flex", stack:"flex", points:[[18, 0], [40, 0], [40, 30], [18, 30]]}
  ];
  rfPar.stackup.bends = [{id:"b1", name:"Bend1", a:[28, 0], b:[28, 30], angle:90, radius:1, width:1, dynamic:false}];
  rfPar.items.push({id:"vrf-def", kind:"via", x:26.95, y:15, diameter:0.7, drill:0.6, layer:"Multi", net:"S1",
    backdrill:[{side:"top", toLayer:"Inner 3", stubMax:0.1}, {side:"bottom", toLayer:"Inner 4", stubMax:0.1}]});
  const rfRules = WaffleRules.create();
  rfRules.list.find(r => r.type === "flexVias").allowInFlex = true;
  rfRules.list.find(r => r.type === "flexVias").bendKeepout = 0.2;
  const withVSRf = WaffleRules.drc(rfPar, new Map(), rfRules, {types:["flexLayers", "flexVias"]});

  const savedVS = globalThis.WaffleViaStack;
  try {
    globalThis.WaffleViaStack = undefined;
    const noVSExport = WaffleAltiumExport.exportBoard(pProj, parityDoc).content;
    assert.equal(noVSExport, withVSExport, "Altium export without WaffleViaStack matches canonical output");
    assert.ok(!noVSExport.includes("BACKDRILLFROM=Both|BACKDRILLTOPTOLAYER=MID2|BACKDRILLTOPSTUBMAX=5.9055mil\r\n") && !noVSExport.includes("SilkTop"));
    const imp = WafflePCB.read("WorkerParity.PcbDoc", null, noVSExport).documents[0];
    const impArrDup = imp.items.find(i => Math.abs(i.x - 10) < 0.01);
    const impNested = imp.items.find(i => Math.abs(i.x - 15) < 0.01);
    const impDual = imp.items.find(i => Math.abs(i.x - 20) < 0.01);
    assert.equal(impArrDup.backdrill.from, "top");
    assert.equal(impArrDup.backdrill.toLayer, "Inner 2");
    assert.equal(impNested.backdrill.top.toLayer, "Inner 2");
    assert.equal(impNested.backdrill.bottom.toLayer, "Inner 5");
    assert.equal(impDual.backdrill.top.toLayer, "Inner 2");
    assert.equal(impDual.backdrill.bottom.toLayer, "Inner 5");

    assert.deepEqual(S.backdrillPairs(parityDoc, new Map()), withVSPairs, "Stackup backdrillPairs without WaffleViaStack matches canonical output");

    const noVSView3D = WaffleView3DMeasureLayers.collectPlatedFeatures({definitions:[]}, parityDoc, {defs:new Map()});
    assert.equal(noVSView3D.backdrills.length, withVSView3D.backdrills.length, "View3D backdrill bore count matches without WaffleViaStack");
    assert.deepEqual(noVSView3D.barrels.map(b => b.connectedLayers), withVSView3D.barrels.map(b => b.connectedLayers), "View3D connectedLayers match without WaffleViaStack");

    const noVSRf = WaffleRules.drc(rfPar, new Map(), rfRules, {types:["flexLayers", "flexVias"]});
    assert.ok(withVSRf.violations.some(v => v.type === "flexVias"), "default backdrill bore oversize triggers bendKeepout");
    assert.equal(noVSRf.violations.length, withVSRf.violations.length, "RigidFlex DRC without WaffleViaStack matches canonical output");
  } finally {
    globalThis.WaffleViaStack = savedVS;
  }
}

// 9. Stackup UI regressions: drop(row) prunes promoted outer backdrill stops; missing stop layer renders warning row.
{
  function miniEl(tag) {
    let cls = "", text = "";
    const attrs = new Map(), children = [];
    const e = {
      tagName: String(tag).toUpperCase(), style: {setProperty() {}}, dataset: {}, children,
      classList: {
        add(...ns) { const s = new Set(cls.split(/\s+/).filter(Boolean)); ns.forEach(n => s.add(n)); cls = [...s].join(" "); },
        remove(...ns) { const r = new Set(ns); cls = cls.split(/\s+/).filter(c => c && !r.has(c)).join(" "); },
        contains(n) { return cls.split(/\s+/).filter(Boolean).includes(n); }
      },
      get className() { return cls; },
      set className(v) { cls = String(v || ""); },
      get textContent() { return text + children.map(c => c.textContent).join(""); },
      set textContent(v) { text = v == null ? "" : String(v); children.length = 0; },
      append(...nodes) {
        for (const n of nodes) if (n != null && n !== false) {
          if (typeof n === "string") text += n;
          else { children.push(n); if (e.tagName === "SELECT" && n.tagName === "OPTION" && (n.selected || children.length === 1)) e.value = n.value; }
        }
      },
      replaceChildren(...nodes) { children.length = 0; text = ""; e.append(...nodes); },
      setAttribute(k, v) { attrs.set(k, String(v)); if (k === "class") cls = String(v); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      hasAttribute(k) { return attrs.has(k); },
      removeAttribute(k) { attrs.delete(k); },
      matches(s) { return s.split(",").some(p => { p = p.trim(); return p.startsWith(".") ? e.classList.contains(p.slice(1)) : e.tagName === p.toUpperCase(); }); },
      closest() { return null; }, addEventListener() {}, focus() {}, showModal() {}, close() {}, remove() {},
      findAll(pred, out = []) { for (const c of children) { if (pred(c)) out.push(c); c.findAll?.(pred, out); } return out; },
      querySelector(sel) { return e.findAll(n => n.matches(sel))[0] || null; },
      querySelectorAll(sel) { return e.findAll(n => n.matches(sel)); }
    };
    return e;
  }
  const prevDoc = globalThis.document, prevNav = globalThis.WaffleNavCommon, prevUI = globalThis.WaffleUI;
  globalThis.document = {createElement: miniEl, createElementNS: (_ns, t) => miniEl(t), body: miniEl("body"), activeElement: null};
  globalThis.WaffleNavCommon = {elWithAttributes(tag, text, cls, attrs) {
    const n = miniEl(tag); if (text != null) n.textContent = text; if (cls) n.className = cls;
    for (const [k, v] of Object.entries(attrs || {})) n.setAttribute(k, v);
    return n;
  }};
  globalThis.WaffleUI = {nativeButton(text, act, cls, title, opts = {}) {
    const b = miniEl("button"); if (text != null) b.textContent = text; if (cls) b.className = cls;
    if (title) b.title = title; if (opts.ariaLabel) b.setAttribute("aria-label", opts.ariaLabel);
    if (act) b.onclick = act; return b;
  }};
  try {
    const doc = board8();
    doc.stackup.backdrillPairs = [{side:"top", toLayer:"Inner 1", stubMax:0.15}];
    doc.items.push({id:"v-miss", kind:"via", x:10, y:10, diameter:0.6, drill:0.3, layer:"Multi", net:"S1",
      backdrill:{from:"top", toLayer:"Inner 9", stubMax:0.15}});
    const dlg = S.open({doc, project: Waffle.project("BdUI"), defs: new Map(), tab: "vias", edit: fn => fn(), info() {}});
    const bdTable = dlg.findAll(n => n.getAttribute("aria-label") === "Backdrill pairs")[0];
    assert.ok(bdTable.textContent.includes("Inner 9") && bdTable.textContent.includes("Layer missing from the stack"),
      "Backdrill Pairs UI renders orphan warning row for missing stop layer");

    // Delete outer Top copper row -> Inner 1 becomes Top and top->Inner 1 pair is pruned immediately in Backdrill Pairs UI.
    dlg.findAll(n => n.tagName === "BUTTON" && n.textContent === "Delete")[0].onclick();
    assert.ok(!bdTable.textContent.includes("Allowed"), "Promoted outer stop layer pair is pruned on drop()");
  } finally {
    globalThis.document = prevDoc; globalThis.WaffleNavCommon = prevNav; globalThis.WaffleUI = prevUI;
  }
}

// 10. Round-3 regressions: uniform 1e6 backdrill rounding across Waffle/VS/ViaStubs/mirror and Altium pair dedup.
{
  const v = {id:"v-prec", kind:"via", x:10, y:10, diameter:0.6, drill:0.3, layer:"Multi", net:"S1"};
  VS.setBackdrillSide(v, "top", {toLayer:"Inner 2", stubMax:0.1234564, diameter:0.5678914});
  assert.equal(v.backdrill.stubMax, 0.123456, "VS.setBackdrillSide keeps 1e6 precision");
  assert.equal(v.backdrill.diameter, 0.567891, "VS.setBackdrillSide keeps 1e6 diameter precision");

  ST.setBackdrill(v, {from:"bottom", toLayer:"Inner 5", stubMax:0.1111114});
  assert.equal(v.backdrill.bottom.stubMax, 0.111111, "ViaStubs.setBackdrill keeps 1e6 precision with WaffleViaStack");

  const savedVS = globalThis.WaffleViaStack;
  try {
    globalThis.WaffleViaStack = undefined;
    const vNoVS = {id:"v-novs", kind:"via", x:12, y:10, diameter:0.6, drill:0.3, layer:"Multi", net:"S1"};
    ST.setBackdrill(vNoVS, {from:"top", toLayer:"Inner 2", stubMax:0.1234564});
    assert.equal(vNoVS.backdrill.stubMax, 0.123456, "ViaStubs.setBackdrill keeps 1e6 precision without WaffleViaStack");
  } finally {
    globalThis.WaffleViaStack = savedVS;
  }

  const mirrored = A.transformItem(v, A.boardTransform([0, 0], [0, 0], 0, true, 6));
  assert.equal(mirrored.backdrill.top.toLayer, "Inner 2");
  assert.equal(mirrored.backdrill.top.stubMax, 0.111111, "mirror preserves 1e6 precision on swapped top");
  assert.equal(mirrored.backdrill.bottom.toLayer, "Inner 5");
  assert.equal(mirrored.backdrill.bottom.stubMax, 0.123456, "mirror preserves 1e6 precision on swapped bottom");
  assert.equal(mirrored.backdrill.bottom.diameter, 0.567891);
  VS.setBackdrillSide(mirrored, "top", null);
  assert.deepEqual(mirrored.backdrill, {from:"bottom", toLayer:"Inner 5", stubMax:0.123456, diameter:0.567891});

  // Altium export deduplicates overlapping stackup.backdrillPairs and via backdrills.
  const doc = board8();
  doc.stackup.backdrillPairs = [{side:"top", toLayer:"Inner 2", stubMax:0.12, diameter:0.55}];
  doc.items.push({id:"v-dedup", kind:"via", x:10, y:10, diameter:0.6, drill:0.3, layer:"Multi", net:"S1",
    backdrill:{top:{toLayer:"Inner 2", stubMax:0.15, diameter:0.6}, bottom:{toLayer:"Inner 5", stubMax:0.14, diameter:0.65}}});
  const proj = A.project("BdDedup");
  proj.documents[proj.documents.findIndex(d => d.kind === "pcb")] = doc;
  const exp = WaffleAltiumExport.exportBoard(proj, doc).content;
  assert.ok(exp.includes("BACKDRILLPAIRCOUNT=2|"), "overlapping stackup/via top->Inner 2 pair deduplicated to 2 pairs");
  assert.ok(exp.includes("BACKDRILLPAIR0FROM=Top|BACKDRILLPAIR0TOLAYER=MID2"));
  assert.ok(exp.includes("BACKDRILLPAIR1FROM=Bottom|BACKDRILLPAIR1TOLAYER=MID5"));

  // Switchable footprintName in via-stubs.js copperIndex connects via to alternate footprint pad.
  const fpDoc = board8();
  const multiDef = {
    id: "def-sw", name: "SW", prefix: "U",
    footprint: {name: "DEFAULT", pads: [{number: "1", x: 0, y: 0, w: 1.2, h: 1.2, layer: "Top"}], shapes: []},
    footprints: [
      {name: "DEFAULT", pads: [{number: "1", x: 0, y: 0, w: 1.2, h: 1.2, layer: "Top"}], shapes: []},
      {name: "ALT", pads: [{number: "1", x: 5, y: 0, w: 1.2, h: 1.2, layer: "Top"}], shapes: []}
    ]
  };
  fpDoc.items.push(
    {id: "u-sw", kind: "part", def: "def-sw", footprintName: "ALT", ref: "U1", x: 10, y: 10, angle: 0, layer: "Top", pinNets: {"1": "SIG"}},
    {id: "v-sw", kind: "via", x: 15, y: 10, diameter: 0.6, drill: 0.3, layer: "Multi", net: "SIG"},
    {id: "t-sw", kind: "track", layer: "Inner 2", width: 0.2, net: "SIG", points: [[15, 10], [25, 10]]}
  );
  const swRep = ST.report(fpDoc, new Map([["def-sw", multiDef]]));
  assert.deepEqual(swRep.rows[0].used, ["Top", "Inner 2"], "via-stubs resolves switchable footprintName pad on Top");
}

console.log("PASS dual-side backdrilling and Backdrill Pairs table.");
