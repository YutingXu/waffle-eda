"use strict";
// Stackup material library, glass styles, copper roughness per layer,
// frequency-dependent Dk/Df, solder mask Df and surface finish tests.
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of [
  "model", "source-file", "parts", "spatial", "pcb-pours", "pcb-appearance", "zip",
  "vectorize", "pcb-text-rich", "pcb-text", "altium-rules", "rules", "viastack",
  "board-shape", "board-shape-editing", "rigid-flex", "polygon-pour", "bom",
  "fab-outputs", "mcad-xml", "ipc2581", "format-2-codec", "format-2-units",
  "format-2-values", "impedance", "field-solver", "stackup-materials", "stackup", "altium-stackup"
]) {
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

// 5. Custom materials coercion, custom glass/foil/finish round-trips, coverlay-pi & inline foil.
{
  const cleaned = M.cleanCustomMaterials([
    {
      id:"cust-huray", category:"foil", name:"Custom Huray Foil",
      model:"huray", rq:0.35, rz:1.8, hurayRadius:0.18, hurayN:12, hurayAhex:8.5, sr:2.1, ratio:1.05,
      df:null, thickness:"", dkFreq:null, rfLossFactor:null
    },
    {
      id:"cust-glass", category:"glass", name:"Custom Spread 1035",
      thickness:0.06, resinPct:68, spread:true, glassType:"NE-glass", pitch:0.32
    },
    {
      id:"cust-fin", category:"finish", name:"Custom ENEPIG",
      thickness:0.00015, conductivity:4.2e7, rfLossFactor:1.14, leadFree:true
    },
    {
      id:"cust-lam", category:"laminate", name:"Custom Megtron",
      kind:"both", tg:210, dk:3.4, df:0.003, dkFreq:10, dispersion:"table",
      resinDk:2.8, resinDf:0.0035, glassDk:4.6, glassDf:0.0015,
      dkTable:[{fGHz:1, dk:3.45, df:0.0025}, {fGHz:10, dk:3.4, df:0.003}]
    }
  ]);
  const [foil, glass, fin, lam] = cleaned;
  // null/"" must NOT coerce to 0.
  assert.equal(foil.df, undefined);
  assert.equal(foil.thickness, undefined);
  assert.equal(foil.dkFreq, undefined);
  assert.equal(foil.rfLossFactor, undefined);
  // Category-specific fields preserved.
  assert.equal(foil.model, "huray");
  assert.equal(foil.rz, 1.8);
  assert.equal(foil.hurayRadius, 0.18);
  assert.equal(foil.hurayN, 12);
  assert.equal(foil.hurayAhex, 8.5);
  assert.equal(foil.sr, 2.1);
  assert.equal(foil.ratio, 1.05);
  assert.equal(glass.spread, true);
  assert.equal(glass.glassType, "NE-glass");
  assert.equal(glass.pitch, 0.32);
  assert.equal(fin.conductivity, 4.2e7);
  assert.equal(fin.leadFree, true);
  assert.equal(lam.dispersion, "table");
  assert.equal(lam.tg, 210);
  assert.equal(lam.resinDk, 2.8);
  assert.equal(lam.dkTable.length, 2);

  // Custom glass style via glassAdjusted(..., custom) and inclusive 10%/95% resinPct bounds.
  const adj = M.glassAdjusted(lam, "cust-glass", undefined, cleaned);
  assert.equal(adj.resinPct, 68);
  assert.equal(adj.glassStyle, "cust-glass");
  assert.equal(M.glassAdjusted(lam, "cust-glass", 10, cleaned).resinPct, 10);
  assert.equal(M.glassAdjusted(lam, "cust-glass", 95, cleaned).resinPct, 95);

  // coverlay-pi is reachable for Coverlay, Solder Mask clears stale dkTable, inline foil works.
  const cov = S.blank("Coverlay");
  M.applyToLayer(cov, "coverlay-pi");
  assert.equal(cov.materialId, "coverlay-pi");
  assert.equal(cov.dk, 3.4);
  const sm = {type:"Solder Mask", name:"SM", material:"Old", thickness:0.015, dk:4, df:0.03, dispersion:"table", dkTable:[{fGHz:1, dk:4, df:0.03}]};
  M.applyToLayer(sm, "lpi-green");
  assert.equal(sm.dkTable, undefined);
  assert.equal(sm.dispersion, "djordjevic-sarkar");
  const sig = {type:"Signal", name:"Top", material:"Copper", thickness:0.035, foil:"HVLP"};
  M.applyToLayer(sig, {name:"Inline", model:"huray", rq:0.3, hurayRadius:0.15, sr:1.5});
  assert.equal(sig.foil, undefined);
  assert.equal(sig.roughness.model, "huray");
  assert.equal(sig.roughness.hurayRadius, 0.15);

  // fieldSignature distinguishes hurayN / hurayAhex / ratio / rz changes.
  const gA = {structure:"microstrip", h:0.2, t:0.035, er:4, tanD:0.02, roughness:{model:"huray", hurayRadius:0.25, hurayN:12, hurayAhex:9.0, ratio:1.0}};
  const gB = {structure:"microstrip", h:0.2, t:0.035, er:4, tanD:0.02, roughness:{model:"huray", hurayRadius:0.25, hurayN:16, hurayAhex:9.0, ratio:1.2}};
  const pfSig = {type:"single", target:50, tolerance:10, freq:10, policy:"fab"};
  assert.notEqual(S.fieldSignature(pfSig, {width:0.2}, gA, "normal"), S.fieldSignature(pfSig, {width:0.2}, gB, "normal"));
}

// 6. Layer-default dispersion, dkTable propagation, stripline dispersion, Huray parity.
{
  const stack = S.preset(4);
  const diel1 = stack.layers.find(l => l.type === "Dielectric");
  M.applyToLayer(diel1, "megtron6");
  // Explicitly set core layer to "static": "Layer default" (no profile.dispersion) must NOT override it!
  const dielStatic = {...diel1, dispersion:"static"};
  const stStatic = {...stack, layers:stack.layers.map(l => l === diel1 ? dielStatic : l)};
  const pDefault = {id:"def", name:"50R", type:"single", target:50, tolerance:10, freq:10, layers:{Top:{enabled:true, width:0.2}}};
  const rStatDef = S.resolveProfileLayer(stStatic, pDefault, "Top");
  const pForceDS = {...pDefault, dispersion:"djordjevic-sarkar"};
  const rStatDS = S.resolveProfileLayer(stStatic, pForceDS, "Top");
  assert.ok(rStatDef.z < rStatDS.z, "Layer default preserves static layer Dk while explicit DS disperses Dk down (raising Z0)");

  // Without profile.freq, non-static Megtron6 (dkFreq: 10) still evaluates dispersed at 1 GHz vs static 10 GHz ref.
  const pNoFreq = {id:"nf", name:"50R", type:"single", target:50, tolerance:10, layers:{Top:{enabled:true, width:0.2}}};
  const rMeg1G = S.resolveProfileLayer(stack, pNoFreq, "Top");
  assert.ok(Math.abs(rMeg1G.geometry.er - 3.6) > 0.01, "Megtron6 dkFreq=10 disperses to 1 GHz when profile.freq is unset");

  // fieldSignature with {fGHz, dispersion} matches applySolvedWidths expectation.
  const gOpts = {fGHz:10, ...(pDefault.dispersion ? {dispersion:pDefault.dispersion} : null)};
  const gFixed = I.geometry(stStatic.layers, "Top", null, gOpts);
  const pFixed = {...pDefault, layers:{Top:{enabled:true, width:0.2}}};
  assert.equal(S.fieldSignature(pFixed, pFixed.layers.Top, gFixed, "normal"), S.resolveProfileLayer(stStatic, pFixed, "Top").fieldSig);

  // "table" fallback without dkTable aligns across closed-form and 2D field solver.
  const noTbl = {type:"Dielectric", dk:4.2, df:0.02, dkFreq:1};
  const cfNoTbl = I.dielectricAt(noTbl, 10, {dispersion:"table"});
  const dsNoTbl = I.dielectricAt(noTbl, 10, {dispersion:"djordjevic-sarkar"});
  assert.ok(Math.abs(cfNoTbl.er - dsNoTbl.er) < 1e-9, "table mode without dkTable falls back to Djordjevic-Sarkar like 2D field solver");

  // Geometry forwards dkTable / dkTable1 / dkTable2 / cover.dkTable and _dispersed prevents double dispersion.
  const gTbl = I.geometry(stack.layers, "Top");
  assert.ok(Array.isArray(gTbl.dkTable) && gTbl.dkTable.length >= 3, "I.geometry forwards dkTable");
  const st6 = S.preset(6);
  M.applyToLayer(st6.layers.find(l => l.type === "Dielectric"), "megtron6");
  const innerIdx = st6.layers.findIndex(l => l.key === "Inner 2");
  M.applyToLayer(st6.layers[innerIdx - 1], "fr4-std");
  M.applyToLayer(st6.layers[innerIdx + 1], "ro4350b");
  const gSL = I.geometry(st6.layers, "Inner 2");
  assert.ok(Array.isArray(gSL.dkTable1) && Array.isArray(gSL.dkTable2), "Stripline forwards dkTable1 and dkTable2");
  const rSL = I.solve({...gSL, w:0.15, freq:10, dispersion:"djordjevic-sarkar"});
  const gSLDisp = I.geometry(st6.layers, "Inner 2", null, {fGHz:10, dispersion:"djordjevic-sarkar"});
  const rSLPre = I.solve({...gSLDisp, w:0.15, freq:10});
  assert.ok(Math.abs(rSL.z - rSLPre.z) < 1e-4, "Direct stripline solve disperses halves matching geometry() dispersion");
  const fsPre = FS.solve({...gSLDisp, w:0.15}, {fGHz:10, dispersion:"djordjevic-sarkar", quality:"fast"});
  const fsPreNoDisp = FS.solve({...gSLDisp, w:0.15, freq:10}, {quality:"fast"});
  assert.ok(Math.abs(fsPre.z - fsPreNoDisp.z) < 1e-4, "_dispersed geometry does not double-disperse in FieldSolver");

  // Altium Huray import + explicit zero radius + missing-radius rq fallback parity across solvers.
  const altHuray = [
    "STACKUPVERSION=8",
    "LAYER_V8_0NAME=Top|LAYER_V8_0TYPEID={F4ECCD87-2CFB-4F37-BE50-4F3A272B4D01}|LAYER_V8_0$LSM$THICKNESS=0.035mm|LAYER_V8_0$LSM$ROUGHNESS=0.25um|LAYER_V8_0$LSM$ROUGHNESSMODEL=Huray",
    "LAYER_V8_1NAME=Core|LAYER_V8_1TYPEID={136C62EF-1FA6-4897-AE71-7E797B632B92}|LAYER_V8_1$LSM$THICKNESS=0.2mm|LAYER_V8_1$LSM$DIELECTRICCONSTANT=3.6",
    "LAYER_V8_2NAME=Bottom|LAYER_V8_2TYPEID={F4ECCD87-2CFB-4F37-BE50-4F3A272B4D01}|LAYER_V8_2$LSM$THICKNESS=0.035mm|LAYER_V8_2$LSM$ROUGHNESS=0um|LAYER_V8_2$LSM$ROUGHNESSMODEL=Huray"
  ].join("|");
  const parsedHuray = WaffleAltiumStackup.parse(altHuray).stackup;
  const topRough = parsedHuray.layers[0].roughness;
  const botRough = parsedHuray.layers[2].roughness;
  assert.equal(topRough.hurayRadius, 0.125);
  assert.equal(topRough.hurayN, 14);
  assert.equal(botRough.rq, 0);
  assert.equal(botRough.hurayRadius, 0);
  const kClosed = I.roughnessFactor(topRough, 10);
  const kField = FS.roughness.huray(10, topRough);
  assert.ok(Math.abs(kClosed - kField) < 1e-9, "Altium Huray roughnessFactor matches between closed-form and FieldSolver");
  assert.equal(I.roughnessFactor({model:"huray", hurayRadius:0}, 10), 1, "Explicit hurayRadius=0 gives smooth factor 1");
  assert.equal(FS.roughness.huray(10, {hurayRadius:0}), 1, "FieldSolver hurayRadius=0 gives smooth factor 1");
  assert.equal(I.roughnessFactor({model:"huray", rq:0.25}, 10), FS.roughness.huray(10, {rq:0.25}), "Huray missing radius falls back identically on rq");
  const gFin = {structure:"microstrip", w:0.25, h:0.2, t:0.035, er:4, tanD:0.02, freq:10, roughness:topRough, finishLossFactor:1.15};
  const sCF = I.solve(gFin), sFS = FS.solve(gFin, {quality:"fast"});
  assert.ok(Math.abs(sCF.loss.roughnessFactor - sFS.loss.roughnessFactor) < 1e-9, "Both solvers report pure copper roughnessFactor");
  assert.ok(Math.abs(sCF.loss.finishFactor - sFS.loss.finishFactor) < 1e-9, "Both solvers expose finishFactor consistently");
}

// 7. Format-2 scalar path scoping & IPC-2581 Huray without rq.
{
  const V = WaffleFormat2Values;
  const docSettings = {
    mcad:{enclosure:{name:"box", rz:90, gap:1}},
    meta:{freq:"100", conductivity:"5", sr:"2", rz:"10"},
    stackup:{layers:[{type:"Signal", name:"Top", thickness:0.035, roughness:{model:"huray", rq:0.5, rz:2.5, sr:1.6}}], impedanceProfiles:[{id:"p1", freq:10.5}]}
  };
  const enc = V.encode(docSettings);
  assert.equal(enc.mcad.enclosure.rz, 90, "mcad.enclosure.rz must remain native integer");
  assert.equal(enc.stackup.layers[0].roughness.rz, "2.5", "stackup roughness.rz encodes as exact decimal string");
  assert.equal(enc.stackup.impedanceProfiles[0].freq, "10.5", "stackup impedance profile freq encodes cleanly");
  const dec = V.decode(enc);
  assert.equal(dec.mcad.enclosure.rz, 90);
  assert.equal(dec.meta.freq, "100", "non-stackup metadata string 'freq' stays string");
  assert.equal(dec.meta.conductivity, "5", "non-stackup metadata string 'conductivity' stays string");
  assert.equal(dec.meta.sr, "2", "non-stackup metadata string 'sr' stays string");
  assert.equal(dec.meta.rz, "10", "non-stackup metadata string 'rz' stays string");
  assert.equal(dec.stackup.layers[0].roughness.rz, 2.5);
  assert.equal(dec.stackup.impedanceProfiles[0].freq, 10.5);
  // Standalone layer member record decode preserves stackup scalar decoding.
  const layerRec = V.encode({type:"Signal", name:"Top", thickness:0.035, roughness:{model:"huray", hurayRadius:0.35, sr:2.4}});
  const layerDec = V.decode(layerRec);
  assert.equal(layerDec.roughness.hurayRadius, 0.35);
  assert.equal(layerDec.roughness.sr, 2.4);

  // IPC-2581 exports Huray specs even without rq, plus glassStyle & resinPct.
  const proj = WaffleParts.example(), pcb = proj.documents.find(d => d.kind === "pcb");
  pcb.stackup = S.preset(4);
  pcb.stackup.layers.find(l => l.key === "Top").roughness = {model:"huray", hurayRadius:0.35, sr:2.4};
  const d1 = pcb.stackup.layers.find(l => l.type === "Dielectric");
  d1.glassStyle = "1080"; d1.resinPct = 63;
  const ipc = WaffleIPC2581.build(proj, pcb);
  assert.ok(WaffleIPC2581.check(ipc.content).ok, "IPC-2581 check passes for Huray without rq");
  assert.ok(ipc.content.includes("COPPER_ROUGHNESS_HURAY_RADIUS_UM=0.35"), "IPC-2581 emits Huray radius without rq");
  assert.ok(ipc.content.includes("COPPER_ROUGHNESS_HURAY_SR=2.4"), "IPC-2581 emits Huray SR without rq");
  assert.ok(ipc.content.includes('type="GLASS_STYLE"'), "IPC-2581 emits glassStyle");
  assert.ok(ipc.content.includes('type="RESIN_CONTENT"'), "IPC-2581 emits resinPct");
}

// 8. Round-2 regressions: Huray sr=0, smooth/none parity, roughnessFromFoil coercion, finish clearing.
{
  // Explicit Huray sr = 0 yields K = ratio across roughnessFromFoil, WaffleImpedance and WaffleFieldSolver.
  const rZeroSr = M.roughnessFromFoil({model:"huray", hurayRadius:0.35, sr:0});
  assert.equal(rZeroSr.sr, 0, "roughnessFromFoil preserves explicit sr: 0");
  assert.equal(I.roughnessFactor(rZeroSr, 5), 1, "WaffleImpedance sr: 0 gives smooth factor 1");
  assert.equal(FS.roughness.huray(5, rZeroSr), 1, "WaffleFieldSolver sr: 0 gives smooth factor 1");
  assert.equal(I.roughnessFactor({model:"huray", hurayRadius:0.35, sr:0, ratio:1.12}, 5), 1.12);
  assert.equal(FS.roughness.huray(5, {hurayRadius:0.35, sr:0, ratio:1.12}), 1.12);
  assert.equal(I.roughnessFactor({model:"huray", spheres:[{radius:0.35}], sr:0}, 5), 1);
  assert.equal(FS.roughness.huray(5, {spheres:[{radius:0.35}], sr:0}), 1);
  const gZeroSr = {structure:"microstrip", w:0.25, h:0.2, t:0.035, er:4, tanD:0.02, freq:5, roughness:rZeroSr};
  assert.equal(I.solve(gZeroSr).loss.roughnessFactor, 1);
  assert.equal(FS.solve(gZeroSr, {quality:"fast"}).loss.roughnessFactor, 1);

  // Empty string / boolean foil fields must not coerce to 0 in roughnessFromFoil.
  const rBlank = M.roughnessFromFoil({model:"huray", hurayRadius:"", hurayN:false, rq:0.5});
  assert.equal(rBlank.hurayRadius, undefined, "empty string hurayRadius is omitted rather than coerced to 0");
  assert.equal(rBlank.hurayN, undefined, "boolean hurayN is omitted rather than coerced to 0");
  assert.equal(rBlank.rq, 0.5);

  // model: "smooth" / "none" agrees across WaffleImpedance and WaffleFieldSolver.
  assert.equal(I.roughnessFactor({model:"smooth"}, 5), 1);
  assert.equal(I.roughnessFactor({model:"none"}, 5), 1);
  assert.equal(FS.solve({...gZeroSr, roughness:{model:"smooth"}}, {quality:"fast"}).loss.roughnessFactor, 1);
  assert.equal(FS.solve({...gZeroSr, roughness:{model:"none"}}, {quality:"fast"}).loss.roughnessFactor, 1);

  // applyToLayer clears stale Surface Finish rfLossFactor / conductivity when target omits them.
  const fin = S.blank("Surface Finish", "Top Finish");
  M.applyToLayer(fin, "ENIG");
  assert.equal(fin.rfLossFactor, 1.15);
  assert.equal(fin.conductivity, 4.1e7);
  M.applyToLayer(fin, {id:"bare-cu", name:"Bare Copper", thickness:0});
  assert.equal(fin.rfLossFactor, undefined, "stale rfLossFactor deleted on finish switch");
  assert.equal(fin.conductivity, undefined, "stale conductivity deleted on finish switch");
}

// 9. Stackup UI regressions: Surface Finish stale rfLossFactor clearing, foil custom label & Huray SR row.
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
    const proj = Waffle.project("StkUI"), doc = proj.documents.find(d => d.kind === "pcb");
    doc.stackup = S.preset(4);
    const finLayer = S.blank("Surface Finish", "Top Finish");
    M.applyToLayer(finLayer, "ENIG");
    doc.stackup.layers.unshift(finLayer);
    doc.stackup.materials = [{id:"cust-huray-norq", category:"foil", name:"NoRq Huray", model:"huray", hurayRadius:0.25, sr:1.8}];
    const dlg = S.open({doc, project: proj, defs: new Map(), edit: fn => fn(), info() {}});
    const byAria = label => dlg.findAll(n => n.getAttribute("aria-label") === label)[0];

    // Select Top Finish row via cross-section band click and check ENIG -> Custom / manual clearing.
    const finBand = dlg.findAll(n => n.classList.contains("stk-svg-band") && /Top Finish/.test(n.getAttribute("aria-label") || ""))[0];
    finBand.onclick();
    assert.equal(byAria("Surface finish RF loss factor").value, "1.15");
    const libSel = byAria("Material library preset");
    libSel.value = ""; libSel.onchange();
    assert.equal(byAria("Surface finish RF loss factor").value, "", "Custom / manual clears stale rfLossFactor from UI");
    libSel.value = "ENIG"; libSel.onchange();
    assert.equal(byAria("Surface finish RF loss factor").value, "1.15");
    const matIn = byAria("Selected layer material");
    matIn.value = "OSP"; matIn.onchange();
    assert.equal(byAria("Surface finish RF loss factor").value, "", "Editing material name clears stale rfLossFactor");
    dlg.findAll(n => n.tagName === "BUTTON" && n.textContent === "OK")[0].onclick();
    const savedFin = doc.stackup.layers.find(l => l.type === "Surface Finish");
    assert.equal(savedFin.rfLossFactor, undefined, "Committed manual finish carries no stale rfLossFactor");
    assert.equal(savedFin.conductivity, undefined, "Committed manual finish carries no stale conductivity");

    // Re-open on copper layer: custom foil without rq has no "undefined", Huray SR sits in its own .ui-prop-row, custom roughness shows "Custom / manual…".
    const dlg2 = S.open({doc, project: proj, defs: new Map(), edit: fn => fn(), info() {}});
    const foilSel = dlg2.findAll(n => n.getAttribute("aria-label") === "Copper foil grade")[0];
    const noRqOpt = foilSel.children.find(o => o.value === "cust-huray-norq");
    assert.ok(noRqOpt && !/undefined/.test(noRqOpt.textContent), "Huray foil without rq omits Rq undefined");
    foilSel.value = "cust-huray-norq"; foilSel.onchange();
    const rPairs = dlg2.findAll(n => n.classList.contains("stk-prop-pair") && n.findAll(c => c.getAttribute("aria-label") === "Copper roughness model").length);
    assert.equal(rPairs.length, 1);
    assert.equal(rPairs[0].children.length, 2, "Roughness .stk-prop-pair holds 2 controls even for Huray");
    const srIn = dlg2.findAll(n => n.getAttribute("aria-label") === "Huray matte surface area ratio SR")[0];
    assert.ok(srIn, "Huray SR renders in its own property row");
    srIn.value = "0"; srIn.onchange();
    const foilSelAfter = dlg2.findAll(n => n.getAttribute("aria-label") === "Copper foil grade")[0];
    assert.equal(foilSelAfter.value, "__custom__", "Editing roughness shows Custom / manual rather than Default (Smooth)");
  } finally {
    globalThis.document = prevDoc; globalThis.WaffleNavCommon = prevNav; globalThis.WaffleUI = prevUI;
  }
}

// 10. Round-3 regressions: fieldSignature omitted vs 0 roughness, cache invalidation, cleanRoughness & Huray loop parity.
{
  const pf = {id:"r3", name:"50R", type:"single", target:50, tolerance:10, freq:10, solver:"field-solver", policy:"fab"};
  const baseG = {structure:"microstrip", h:0.2, t:0.035, er:4, tanD:0.02};
  const sig = roughness => S.fieldSignature(pf, {width:0.2}, {...baseG, roughness}, "normal");

  assert.notEqual(sig({model:"huray", hurayRadius:0.35}), sig({model:"huray", hurayRadius:0.35, sr:0}),
    "fieldSignature must distinguish omitted Huray sr from explicit sr: 0");
  assert.notEqual(sig({model:"hammerstad"}), sig({model:"hammerstad", rq:0}),
    "fieldSignature must distinguish omitted Hammerstad rq from explicit rq: 0");
  assert.notEqual(sig({model:"groisse"}), sig({model:"groisse", rq:0}),
    "fieldSignature must distinguish omitted Groisse rq from explicit rq: 0");
  assert.notEqual(sig({model:"huray", rq:0.5}), sig({model:"huray", rq:0.5, hurayRadius:0}),
    "fieldSignature must distinguish omitted hurayRadius from explicit hurayRadius: 0");
  assert.notEqual(sig({model:"huray"}), sig({model:"huray", hurayN:0}),
    "fieldSignature must distinguish omitted hurayN from explicit 0");
  assert.notEqual(sig({model:"huray"}), sig({model:"huray", hurayAhex:0}),
    "fieldSignature must distinguish omitted hurayAhex from explicit 0");
  assert.notEqual(sig({model:"hammerstad", rq:1}), sig({model:"hammerstad", rq:1, rz:0}));
  assert.notEqual(sig({model:"hammerstad", rq:1}), sig({model:"hammerstad", rq:1, topRq:0}));
  assert.notEqual(sig({model:"hammerstad", rq:1}), sig({model:"hammerstad", rq:1, bottomRq:0}));

  // Changing Huray sr from omitted to 0 invalidates a cached 2D Field Solver result in resolveProfileLayer.
  const st = S.preset(4);
  const top = st.layers.find(l => l.key === "Top");
  top.roughness = {model:"huray", hurayRadius:0.35};
  const prof = {...pf, layers:{Top:{enabled:true, width:0.2}}};
  const rOmit = S.resolveProfileLayer(st, prof, "Top");
  const solved = FS.solve({...rOmit.geom, w:0.2}, {quality:"fast"});
  prof.layers.Top.field = S.packFieldResult(rOmit.fieldSig, "fast", 0.2, null, null, false, "fixed", solved);
  const rCached = S.resolveProfileLayer(st, prof, "Top");
  assert.equal(rCached.stale, false, "cached field result hits when roughness is unchanged");
  assert.ok(solved.loss.roughnessFactor > 1.2, "omitted Huray sr yields >1 roughnessFactor");

  top.roughness = {model:"huray", hurayRadius:0.35, sr:0};
  const rZeroSr = S.resolveProfileLayer(st, prof, "Top");
  assert.notEqual(rZeroSr.fieldSig, rOmit.fieldSig);
  assert.equal(rZeroSr.stale, true, "setting Huray sr: 0 must invalidate stale cached 2D result");
  const solvedZero = FS.solve({...rZeroSr.geom, w:0.2}, {quality:"fast"});
  assert.equal(solvedZero.loss.roughnessFactor, 1, "explicit Huray sr: 0 yields smooth factor 1");

  // cleanRoughness normalization via shared WaffleStackupMaterials helper.
  const normSt = S.preset(4);
  normSt.layers.find(l => l.key === "Top").roughness = {model:"hammerstad"};
  normSt.layers.find(l => l.key === "Bottom").roughness = {model:"huray", radius:0.3, N:12, Ahex:8.5, topRq:0.4, bottomRq:0.6, sr:0, ratio:1.1};
  const normed = S.normalize(JSON.parse(JSON.stringify(normSt)));
  assert.equal(normed.layers.find(l => l.key === "Top").roughness, undefined, "empty hammerstad roughness normalizes to omitted");
  assert.deepEqual(normed.layers.find(l => l.key === "Bottom").roughness,
    {model:"huray", hurayRadius:0.3, hurayN:12, hurayAhex:8.5, sr:0, ratio:1.1, topRq:0.4, bottomRq:0.6});

  // Huray unified single/multi-sphere loop parity across WaffleImpedance and WaffleFieldSolver.
  const multi = {model:"huray", spheres:[{radius:0.35}, {radius:0.2, N:10}], hurayAhex:8.5, sr:0};
  assert.ok(Math.abs(I.roughnessFactor(multi, 10) - FS.roughness.huray(10, multi)) < 1e-12, "multi-sphere Huray matches across solvers");
  assert.ok(I.roughnessFactor(multi, 10) > 1, "multi-sphere Huray ignores scalar sr: 0 when list.length > 1");
  const rqFallback = {model:"huray", rq:0.4, spheres:[{N:10}]};
  assert.ok(Math.abs(I.roughnessFactor(rqFallback, 10) - FS.roughness.huray(10, rqFallback)) < 1e-12);
  assert.equal(I.roughnessFactor({model:"huray", hurayRadius:0, spheres:[{N:10}]}, 10), 1);
  assert.equal(FS.roughness.huray(10, {hurayRadius:0, spheres:[{N:10}]}), 1);
}

console.log("PASS stackup material library, glass styles, copper roughness, frequency-dependent Dk/Df, solder mask and surface finish.");
