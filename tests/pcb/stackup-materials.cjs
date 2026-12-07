"use strict";
// Stackup material library, glass styles, copper roughness per layer,
// frequency-dependent Dk/Df, solder mask Df and surface finish tests.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "impedance", "field-solver", "stackup-materials", "stackup", "altium-stackup"]) {
  require(appFile(m + ".js"));
}

const M = WaffleStackupMaterials;
const S = WaffleStackup;
const I = WaffleImpedance;
const FS = WaffleFieldSolver;

// 1. Catalog completeness and glass-style Lichtenecker adjustment.
{
  assert.ok(M.LAMINATES.length >= 10, "expected >=10 laminates");
  assert.ok(M.GLASS_STYLES.length >= 7, "expected >=7 glass styles");
  assert.ok(M.COPPER_FOILS.length >= 5, "expected >=5 copper foil grades");
  assert.ok(M.SOLDER_MASKS.length >= 5, "expected >=5 solder masks");
  assert.ok(M.SURFACE_FINISHES.length >= 6, "expected >=6 surface finishes");

  const fr408 = M.find("fr408hr", "laminate");
  assert.ok(fr408 && fr408.dk < 4 && fr408.df < 0.01);
  const g106 = M.glassAdjusted(fr408, "106");
  const g7628 = M.glassAdjusted(fr408, "7628");
  assert.ok(g7628.dk > g106.dk, "7628 (lower resin, more glass) should have higher Dk than 106");
  assert.ok(g106.df > g7628.df, "106 (higher resin) should have higher Df than 7628");
  assert.equal(M.glassAdjusted(fr408, "1067").spread, true, "1067 is spread glass");
  assert.equal(g106.spread, false);
}

// 2. Apply material library entries to stackup layers, normalize, and propagate to substacks.
{
  const stack = S.preset(4);
  const top = stack.layers.find(l => l.key === "Top");
  const diel1 = stack.layers.find(l => l.type === "Dielectric");
  const maskTop = stack.layers.find(l => l.type === "Solder Mask");
  const finTop = S.blank("Surface Finish", "Top Surface Finish");
  stack.layers.unshift(finTop);

  M.applyToLayer(top, "HVLP");
  M.applyToLayer(diel1, "megtron6", {glassStyle:"1086", applyThickness:true});
  M.applyToLayer(maskTop, "lpi-rf-lowloss");
  M.applyToLayer(finTop, "ENIG");
  stack.materials = [{id:"custom-rf", category:"laminate", name:"Custom RF", dk:3.1, df:0.0025, dkFreq:10}];
  stack.substacks = [{
    id:"flex-1", name:"Flex", flex:true,
    layers:[S.blank("Coverlay"), {type:"Signal", name:"Top", material:"Copper", thickness:0.035, key:"Top"}, S.blank("Coverlay")]
  }];

  const norm = S.normalize(JSON.parse(JSON.stringify(stack)));
  const nTop = norm.layers.find(l => l.key === "Top");
  const nDiel = norm.layers.find(l => l.type === "Dielectric");
  const nMask = norm.layers.find(l => l.type === "Solder Mask");
  const nFin = norm.layers.find(l => l.type === "Surface Finish");

  assert.equal(nTop.foil, "HVLP");
  assert.equal(nTop.roughness.model, "huray");
  assert.ok(nTop.roughness.hurayRadius > 0);
  assert.equal(nDiel.materialId, "megtron6");
  assert.equal(nDiel.glassStyle, "1086");
  assert.equal(nDiel.dkFreq, 10);
  assert.ok(Array.isArray(nDiel.dkTable) && nDiel.dkTable.length >= 3);
  assert.equal(nMask.materialId, "lpi-rf-lowloss");
  assert.equal(nMask.df, 0.015);
  assert.equal(nFin.materialId, "ENIG");
  assert.equal(nFin.rfLossFactor, 1.15);
  assert.equal(norm.materials.length, 1);
  // Copper roughness propagates to shared copper layers in substacks.
  const subTop = norm.substacks[0].layers.find(l => l.key === "Top");
  assert.equal(subTop.foil, "HVLP");
  assert.equal(subTop.roughness.model, "huray");
}

// 3. Frequency-dependent Dk/Df & per-layer roughness in WaffleImpedance and WaffleFieldSolver.
{
  const stack = S.preset(4);
  const top = stack.layers.find(l => l.key === "Top");
  const diel1 = stack.layers.find(l => l.type === "Dielectric");
  M.applyToLayer(diel1, "fr4-std");

  // Djordjevic-Sarkar: Dk decreases with frequency while staying causal.
  const d1 = I.dielectricAt(diel1, 1, {dispersion:"djordjevic-sarkar"});
  const d10 = I.dielectricAt(diel1, 10, {dispersion:"djordjevic-sarkar"});
  assert.ok(Math.abs(d1.er - diel1.dk) < 1e-6);
  assert.ok(d10.er < d1.er, "Djordjevic-Sarkar Dk should decrease from 1 to 10 GHz");

  // Tabular interpolation matches datasheet endpoints and interpolates smoothly.
  const t1 = I.dielectricAt(diel1, 1, {dispersion:"table"});
  const t5 = I.dielectricAt(diel1, 5, {dispersion:"table"});
  const tMid = I.dielectricAt(diel1, 2.5, {dispersion:"table"});
  assert.equal(t1.er, 4.4);
  assert.equal(t5.er, 4.28);
  assert.ok(tMid.er < t1.er && tMid.er > t5.er);

  // Roughness impact: STD > HVLP > Smooth on conductor loss at 10 GHz.
  const evalAt = (foilId, finishId) => {
    const st = S.normalize(JSON.parse(JSON.stringify(stack)));
    const t = st.layers.find(l => l.key === "Top");
    if (foilId) M.applyToLayer(t, foilId);
    if (finishId) {
      const f = S.blank("Surface Finish", "Top Finish");
      M.applyToLayer(f, finishId);
      st.layers.unshift(f);
    }
    const g = I.geometry(st.layers, "Top", null, {fGHz:10, dispersion:"djordjevic-sarkar"});
    return {g, cf:I.solve({...g, w:0.25, freq:10}), fs:FS.solve({...g, w:0.25, freq:10}, {quality:"fast"})};
  };
  const smooth = evalAt("Smooth");
  const hvlp = evalAt("HVLP");
  const std = evalAt("STD");
  const enig = evalAt("HVLP", "ENIG");
  assert.ok(std.cf.loss.conductor > hvlp.cf.loss.conductor && hvlp.cf.loss.conductor > smooth.cf.loss.conductor,
    "closed-form conductor loss must rank STD > HVLP > Smooth");
  assert.ok(std.fs.loss.alpha_c > hvlp.fs.loss.alpha_c && hvlp.fs.loss.alpha_c > smooth.fs.loss.alpha_c,
    "2D field-solver conductor loss must rank STD > HVLP > Smooth");
  assert.ok(enig.cf.loss.conductor > hvlp.cf.loss.conductor, "ENIG Ni finish increases 10 GHz conductor loss");
  assert.ok(enig.fs.loss.alpha_c > hvlp.fs.loss.alpha_c, "ENIG Ni finish increases 2D field-solver 10 GHz loss");

  // Impedance profile frequency & dispersion affect fieldSignature and resolved impedance.
  const p1 = {id:"p50", name:"50R", type:"single", target:50, tolerance:10, freq:1, dispersion:"djordjevic-sarkar", layers:{Top:{enabled:true, width:0.25}}};
  const p10 = {...p1, freq:10};
  const r1 = S.resolveProfileLayer(stack, p1, "Top");
  const r10 = S.resolveProfileLayer(stack, p10, "Top");
  assert.notEqual(r1.fieldSig, r10.fieldSig, "fieldSignature must change with profile frequency");
  assert.ok(r10.z > r1.z, "lower Dk at 10 GHz raises microstrip impedance");
}

// 4. Altium V8 .stackup roughness, glass style, resin content & solder mask Df parsing.
{
  const alt = [
    "STACKUPVERSION=8",
    "LAYER_V8_0NAME=Top Solder|LAYER_V8_0TYPEID={7B384237-13D8-4318-8BCB-ACCD8D9A51E7}|LAYER_V8_0$LSM$THICKNESS=0.015mm|LAYER_V8_0$LSM$DIELECTRICCONSTANT=3.5|LAYER_V8_0$LSM$LOSSTANGENT=0.025",
    "LAYER_V8_1NAME=Top Layer|LAYER_V8_1TYPEID={F4ECCD87-2CFB-4F37-BE50-4F3A272B4D01}|LAYER_V8_1$LSM$THICKNESS=0.035mm|LAYER_V8_1$LSM$ROUGHNESS=0.5um|LAYER_V8_1$LSM$ROUGHNESSMODEL=Huray",
    "LAYER_V8_2NAME=Core 1|LAYER_V8_2TYPEID={136C62EF-1FA6-4897-AE71-7E797B632B92}|LAYER_V8_2$LSM$THICKNESS=0.2mm|LAYER_V8_2$LSM$DIELECTRICCONSTANT=3.68|LAYER_V8_2$LSM$LOSSTANGENT=0.0092|LAYER_V8_2$LSM$GLASSSTYLE=2116|LAYER_V8_2$LSM$RESINCONTENT=54%|LAYER_V8_2$LSM$FREQUENCY=10GHz",
    "LAYER_V8_3NAME=Bottom Layer|LAYER_V8_3TYPEID={F4ECCD87-2CFB-4F37-BE50-4F3A272B4D01}|LAYER_V8_3$LSM$THICKNESS=0.035mm",
    "LAYER_V8_4NAME=Bottom Solder|LAYER_V8_4TYPEID={7B384237-13D8-4318-8BCB-ACCD8D9A51E7}|LAYER_V8_4$LSM$THICKNESS=0.015mm|LAYER_V8_4$LSM$DIELECTRICCONSTANT=3.5|LAYER_V8_4$LSM$LOSSTANGENT=0.025"
  ].join("|");
  const parsed = WaffleAltiumStackup.parse(alt);
  const s = parsed.stackup;
  assert.equal(s.layers[0].df, 0.025);
  assert.equal(s.layers[1].roughness.model, "huray");
  assert.equal(s.layers[1].roughness.rq, 0.5);
  assert.equal(s.layers[2].glassStyle, "2116");
  assert.equal(s.layers[2].resinPct, 54);
  assert.equal(s.layers[2].dkFreq, 10);
}

console.log("PASS stackup material library, glass styles, copper roughness, frequency-dependent Dk/Df, solder mask and surface finish.");
