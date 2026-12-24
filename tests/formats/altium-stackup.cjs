"use strict";
// Self-contained tests for standalone Altium V8 .stackup parsing, rigid-flex
// substacks, drill pairs, impedance profiles, ruleLayers mapping, and
// end-to-end .stackup + .RUL impedance profile GUID linking.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "impedance", "stackup", "altium-stackup", "altium-records", "altium-rules",
  "design-query-record", "net-intent", "signals", "project-rules", "query-exchange", "rules", "altium-rule-conversion"]) {
  require(appFile(m + ".js"));
}

const P = WaffleAltiumStackup;
const S = WaffleStackup;
const R = WaffleRules;
const D = WaffleAltiumRules;
const close = (a, b, eps = 1e-5, msg) => assert.ok(Math.abs(a - b) <= eps, (msg ? msg + ": " : "") + a + " != " + b);

// 1. 6-layer V8 stackup with planes, prepregs, cores, via spans, and impedance profiles.
const GUID_TOP = "{FB89525D-CAB2-4BCF-A742-111B238004EE}";
const GUID_GND = "{DDD05519-7DA5-4D23-B0AF-13F597180AD5}";
const GUID_INT = "{ECAD9C0E-2C4B-4365-B36F-C174A7D4738A}";
const GUID_PWR = "{FE71D546-F326-4309-96EA-FDD5A553E1B4}";
const GUID_GND2 = "{DF6BCFB3-5480-4A34-93B8-99540DB25029}";
const GUID_BOT = "{4C7B3377-695D-4702-8B3A-1E5A006310CA}";
const GUID_S50 = "{50B16A5E-DD31-40B1-AB10-19C04E722095}";
const GUID_D90 = "{E0695105-82F0-4736-8D7F-577489C53E22}";
const SUB_0 = "{13EAA031-B280-4CD3-AE85-16E25A6D4B70}";

const sample6L = [
  "STACKUPVERSION=1",
  "LAYERMASTERSTACK_V8NAME=Master 6L",
  `LAYERSUBSTACK_V8_0ID=${SUB_0}`,
  "LAYERSUBSTACK_V8_0NAME=Board Layer Stack",
  "LAYERSUBSTACK_V8_0ISFLEX=False",
  // 0: Top Overlay
  "LAYER_V8_0LAYERID=16973830", "LAYER_V8_0ID={228EDA28-013A-4572-8124-B04CEACE9789}",
  "LAYER_V8_0TYPEID={C7EF040E-8D00-490B-B00C-A7E7823FF174}", "LAYER_V8_0NAME=Top Overlay",
  // 1: Top Solder (1.2 mil)
  "LAYER_V8_1LAYERID=16973834", "LAYER_V8_1ID={4FF43893-3232-4503-B2E8-BE9006B8903B}",
  "LAYER_V8_1TYPEID={7B384237-13D8-4318-8BCB-ACCD8D9A51E7}", "LAYER_V8_1NAME=Top Solder",
  "LAYER_V8_1$LSM$Thickness=1.2mil", "LAYER_V8_1$LSM$Material=Solder Resist", "LAYER_V8_1$LSM$DielectricConstant=3.8",
  // 2: Top Layer (1 oz via weight/thickness)
  `LAYER_V8_2LAYERID=16777217`, `LAYER_V8_2ID=${GUID_TOP}`,
  "LAYER_V8_2TYPEID={F4ECCD87-2CFB-4F37-BE50-4F3A272B4D01}", "LAYER_V8_2NAME=Top Layer",
  "LAYER_V8_2COPTHICK=1.378mil", "LAYER_V8_2$LSM$Thickness=1.378mil",
  // 3: Prepreg (100 um)
  "LAYER_V8_3LAYERID=17039361", "LAYER_V8_3ID={D0E9790F-6D5C-428C-A579-1E2754715F11}",
  "LAYER_V8_3TYPEID={1A79611A-039D-4D40-A204-53C26C50F8B5}", "LAYER_V8_3NAME=Dielectric 4",
  "LAYER_V8_3DIELTYPE=2", "LAYER_V8_3$LSM$Thickness=100um", "LAYER_V8_3$LSM$Material=3313",
  "LAYER_V8_3$LSM$DielectricConstant=4.1", "LAYER_V8_3$LSM$LossTangent=0.02",
  // 4: GND Plane (0.5 oz)
  "LAYER_V8_4LAYERID=16842753", `LAYER_V8_4ID=${GUID_GND}`,
  "LAYER_V8_4TYPEID={F59FAB94-C5ED-467D-94CD-F60A323C5D5B}", "LAYER_V8_4NAME=GND",
  "LAYER_V8_4$LSM$Thickness=0.5oz", "LAYER_V8_4$LSM$Material=CF-004",
  // 5: Core (0.55 mm)
  "LAYER_V8_5LAYERID=17039362", "LAYER_V8_5ID={88AF1023-1151-4A4C-8BC6-70006A9A3E85}",
  "LAYER_V8_5TYPEID={136C62EF-1FA6-4897-AE71-7E797B632B92}", "LAYER_V8_5NAME=Dielectric 2",
  "LAYER_V8_5DIELTYPE=1", "LAYER_V8_5DIELHEIGHT=0.55mm", "LAYER_V8_5DIELMATERIAL=Core",
  "LAYER_V8_5DIELCONST=4.6", "LAYER_V8_5$LSM$LossTangent=0.02",
  // 6: INT (Mid-Layer 1 -> Inner 2)
  "LAYER_V8_6LAYERID=16777218", `LAYER_V8_6ID=${GUID_INT}`,
  "LAYER_V8_6TYPEID={F4ECCD87-2CFB-4F37-BE50-4F3A272B4D01}", "LAYER_V8_6NAME=INT",
  "LAYER_V8_6COPTHICK=0.5984mil",
  // 7: Prepreg (108 µm)
  "LAYER_V8_7LAYERID=17039363", "LAYER_V8_7ID={83FEFD93-A4C0-4437-AA4A-81D667EB3E49}",
  "LAYER_V8_7TYPEID={1A79611A-039D-4D40-A204-53C26C50F8B5}", "LAYER_V8_7NAME=Dielectric 1",
  "LAYER_V8_7$LSM$Thickness=108µm", "LAYER_V8_7$LSM$Material=2116", "LAYER_V8_7$LSM$DielectricConstant=4.8",
  // 8: PWR (Mid-Layer 2 -> Inner 3)
  "LAYER_V8_8LAYERID=16777219", `LAYER_V8_8ID=${GUID_PWR}`,
  "LAYER_V8_8TYPEID={F4ECCD87-2CFB-4F37-BE50-4F3A272B4D01}", "LAYER_V8_8NAME=PWR",
  "LAYER_V8_8COPTHICK=0.5984mil",
  // 9: Core (0.02165 in)
  "LAYER_V8_9LAYERID=17039364", "LAYER_V8_9ID={A982B892-CCCF-425C-B3E4-CD28F4EC9827}",
  "LAYER_V8_9TYPEID={136C62EF-1FA6-4897-AE71-7E797B632B92}", "LAYER_V8_9NAME=Dielectric 3",
  "LAYER_V8_9$LSM$Thickness=0.02165inch", "LAYER_V8_9$LSM$Material=Core", "LAYER_V8_9$LSM$DielectricConstant=4.6",
  // 10: GND_2 Plane
  "LAYER_V8_10LAYERID=16842754", `LAYER_V8_10ID=${GUID_GND2}`,
  "LAYER_V8_10TYPEID={F59FAB94-C5ED-467D-94CD-F60A323C5D5B}", "LAYER_V8_10NAME=GND_2",
  "LAYER_V8_10COPTHICK=0.5984mil",
  // 11: Prepreg
  "LAYER_V8_11LAYERID=17039365", "LAYER_V8_11ID={AEE93B28-7166-4CFD-BDF7-C430CAAE35A8}",
  "LAYER_V8_11TYPEID={1A79611A-039D-4D40-A204-53C26C50F8B5}", "LAYER_V8_11NAME=Dielectric 5",
  "LAYER_V8_11$LSM$Thickness=3.9134mil", "LAYER_V8_11$LSM$Material=3313", "LAYER_V8_11$LSM$DielectricConstant=4.1",
  // 12: Bottom Layer
  "LAYER_V8_12LAYERID=16842751", `LAYER_V8_12ID=${GUID_BOT}`,
  "LAYER_V8_12TYPEID={F4ECCD87-2CFB-4F37-BE50-4F3A272B4D01}", "LAYER_V8_12NAME=Bottom Layer",
  "LAYER_V8_12COPTHICK=1.378mil",
  // 13: Bottom Solder
  "LAYER_V8_13LAYERID=16973835", "LAYER_V8_13ID={C56DF2B9-5E98-47C4-B29B-6496177DF8F9}",
  "LAYER_V8_13TYPEID={7B384237-13D8-4318-8BCB-ACCD8D9A51E7}", "LAYER_V8_13NAME=Bottom Solder",
  "LAYER_V8_13$LSM$Thickness=1.2mil", "LAYER_V8_13$LSM$Material=Solder Resist", "LAYER_V8_13$LSM$DielectricConstant=3.8",
  // 14: Bottom Overlay
  "LAYER_V8_14LAYERID=16973831", "LAYER_V8_14ID={FDE9FC90-ED3D-4BCD-B8DC-D4435EAE0002}",
  "LAYER_V8_14TYPEID={C7EF040E-8D00-490B-B00C-A7E7823FF174}", "LAYER_V8_14NAME=Bottom Overlay",
  // Via spans: 1 thru (Top-Bottom, omitted) + 1 blind (Top-GND) + 1 buried (INT-PWR)
  `VIASPAN_V8_${SUB_0}_0FIRSTLAYERID=${GUID_TOP}`, `VIASPAN_V8_${SUB_0}_0LASTLAYERID=${GUID_BOT}`,
  `VIASPAN_V8_${SUB_0}_1FIRSTLAYERID=${GUID_TOP}`, `VIASPAN_V8_${SUB_0}_1LASTLAYERID=${GUID_GND}`,
  `VIASPAN_V8_${SUB_0}_2FIRSTLAYERID=${GUID_PWR}`, `VIASPAN_V8_${SUB_0}_2LASTLAYERID=${GUID_INT}`,
  // Impedance profiles
  `IMPEDANCEPROFILE_V8_0ID=${GUID_S50}`, "IMPEDANCEPROFILE_V8_0NAME=S50", "IMPEDANCEPROFILE_V8_0TYPE=0",
  "IMPEDANCEPROFILE_V8_0IMPEDANCE=50ohm", "IMPEDANCEPROFILE_V8_0TOLERANCE=10%",
  `IMPEDANCEPROFILE_V8_1ID=${GUID_D90}`, "IMPEDANCEPROFILE_V8_1NAME=D90", "IMPEDANCEPROFILE_V8_1TYPE=1",
  "IMPEDANCEPROFILE_V8_1IMPEDANCE=90ohm", "IMPEDANCEPROFILE_V8_1TOLERANCE=10%",
  // Trace impedances
  `TRACEIMPEDANCE_V8_0LAYERID=${GUID_TOP}`, `TRACEIMPEDANCE_V8_0PROFILEID=${GUID_S50}`,
  "TRACEIMPEDANCE_V8_0DIFFERENTIAL=False", `TRACEIMPEDANCE_V8_0BOTREFID=${GUID_GND}`,
  "TRACEIMPEDANCE_V8_0WIDTH=6.1614mil", "TRACEIMPEDANCE_V8_0GAP=5mil",
  `TRACEIMPEDANCE_V8_1LAYERID=${GUID_INT}`, `TRACEIMPEDANCE_V8_1PROFILEID=${GUID_S50}`,
  "TRACEIMPEDANCE_V8_1DIFFERENTIAL=False", `TRACEIMPEDANCE_V8_1TOPREFID=${GUID_GND}`, `TRACEIMPEDANCE_V8_1BOTREFID=${GUID_PWR}`,
  "TRACEIMPEDANCE_V8_1WIDTH=5.6102mil",
  `TRACEIMPEDANCE_V8_2LAYERID=${GUID_TOP}`, `TRACEIMPEDANCE_V8_2PROFILEID=${GUID_D90}`,
  "TRACEIMPEDANCE_V8_2DIFFERENTIAL=True", `TRACEIMPEDANCE_V8_2BOTREFID=${GUID_GND}`,
  "TRACEIMPEDANCE_V8_2WIDTH=5.0984mil", "TRACEIMPEDANCE_V8_2GAP=5mil"
].join("|") + "|";

{
  // Test string with UTF-8 BOM, Uint8Array UTF-8, UTF-16LE, UTF-16BE, Windows-1252.
  const utf8Bom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(sample6L, "utf8")]);
  const utf16le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(sample6L, "utf16le")]);
  const leBytes = Buffer.from(sample6L, "utf16le");
  const beSwapped = Buffer.alloc(leBytes.length);
  for (let i = 0; i < leBytes.length; i += 2) { beSwapped[i] = leBytes[i + 1]; beSwapped[i + 1] = leBytes[i]; }
  const utf16be = Buffer.concat([Buffer.from([0xfe, 0xff]), beSwapped]);
  const cp1252 = Buffer.from(sample6L.replace("Master 6L", "Mat\xe9riel 6L"), "latin1");

  const rStr = P.parse("\uFEFF|" + sample6L);
  const rU8 = P.parse(new Uint8Array(utf8Bom));
  const r16le = P.parse(new Uint8Array(utf16le));
  const r16be = P.parse(new Uint8Array(utf16be));
  const r1252 = P.parse(new Uint8Array(cp1252));

  assert.equal(rStr.summary.name, "Master 6L");
  assert.equal(r1252.summary.name, "Matériel 6L");
  assert.deepEqual(rU8.stackup, rStr.stackup);
  assert.deepEqual(r16le.stackup, rStr.stackup);
  assert.deepEqual(r16be.stackup, rStr.stackup);

  const st = rU8.stackup;
  assert.equal(st.source, "Altium");
  assert.equal(st.layers.length, 15);
  const cu = st.layers.filter(S.isCopper);
  assert.deepEqual(cu.map(l => [l.key, l.name, l.type]), [
    ["Top", "Top Layer", "Signal"],
    ["Inner 1", "GND", "Plane"],
    ["Inner 2", "INT", "Signal"],
    ["Inner 3", "PWR", "Signal"],
    ["Inner 4", "GND_2", "Plane"],
    ["Bottom", "Bottom Layer", "Signal"]
  ]);
  // Check units: 100 um -> 0.1 mm, 0.5 oz -> 0.0175 mm, 108 µm -> 0.108 mm, 0.02165 in -> 0.54991 mm
  close(st.layers[3].thickness, 0.1, 1e-6);
  assert.equal(st.layers[3].dielectric, "Prepreg");
  assert.equal(st.layers[3].dk, 4.1);
  assert.equal(st.layers[3].df, 0.02);
  close(st.layers[4].thickness, 0.0175, 1e-6);
  close(st.layers[5].thickness, 0.55, 1e-6);
  assert.equal(st.layers[5].dielectric, "Core");
  close(st.layers[7].thickness, 0.108, 1e-6);
  close(st.layers[9].thickness, 0.02165 * 25.4, 1e-5);
  close(rU8.summary.totalThicknessMm, 1.608, 0.02);

  // Rule layer mapping: Mid-Layer 1 -> Inner 2, Mid-Layer 2 -> Inner 3, Inner 3/4 unmapped -> null
  assert.deepEqual(rU8.ruleLayers, {
    "Inner 1": "Inner 2",
    "Inner 2": "Inner 3",
    "Inner 3": null,
    "Inner 4": null
  });

  // Drill pairs: Top-Bottom omitted, Top-Inner 1 kept, Inner 2-Inner 3 ordered properly.
  assert.deepEqual(st.drillPairs, [
    {from: "Top", to: "Inner 1"},
    {from: "Inner 2", to: "Inner 3"}
  ]);

  // Impedance profiles keep Altium GUIDs and trace geometry.
  assert.equal(st.impedanceProfiles.length, 2);
  const [s50, d90] = st.impedanceProfiles;
  assert.equal(s50.id, GUID_S50);
  assert.equal(s50.name, "S50");
  assert.equal(s50.type, "single");
  assert.equal(s50.target, 50);
  assert.equal(s50.tolerance, 10);
  close(s50.layers.Top.width, 6.1614 * 0.0254, 1e-6);
  assert.equal(s50.layers.Top.gap, undefined, "single-ended profile does not keep Altium default clearance as pair gap");
  assert.deepEqual(s50.layers.Top.reference, [null, "Inner 1"]);
  assert.deepEqual(s50.layers["Inner 2"].reference, ["Inner 1", "Inner 3"]);
  assert.equal(d90.id, GUID_D90);
  assert.equal(d90.type, "diff");
  assert.equal(d90.target, 90);
  close(d90.layers.Top.width, 5.0984 * 0.0254, 1e-6);
  close(d90.layers.Top.gap, 5 * 0.0254, 1e-6);

  // End-to-end .stackup + .RUL impedance GUID linking & mid-layer rule resolution.
  const board = Waffle.sheet("pcb", "Board");
  board.stackup = st;
  board.sourceRuleLayers = rU8.ruleLayers;
  const rulBytes = Buffer.from([
    `RULEKIND=Width|NAME=Width_Imp|ENABLED=TRUE|NETSCOPE=AnyNet|LAYERKIND=SameLayer|SCOPE1EXPRESSION=InNet('CLK')|SCOPE2EXPRESSION=All|PRIORITY=1|MINLIMIT=5.6102mil|PREFEREDWIDTH=6.1614mil|MAXLIMIT=6.1614mil|MIDLAYER1_MAXWIDTH=5.6102mil|MIDLAYER2_MINWIDTH=5.6102mil|IMPEDANCEPROFILEDRIVEN=TRUE|IMPEDANCEPROFILEID=${GUID_S50.toLowerCase()}`,
    `RULEKIND=DiffPairsRouting|NAME=Diff_USB|ENABLED=TRUE|NETSCOPE=AnyNet|LAYERKIND=SameLayer|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|PRIORITY=1|MINWIDTH=5.0984mil|PREFEREDWIDTH=5.0984mil|MAXWIDTH=5.0984mil|MINGAP=5mil|PREFEREDGAP=5mil|MAXGAP=5mil|IMPEDANCEPROFILEDRIVEN=TRUE|IMPEDANCEPROFILEID=${GUID_D90}`,
    `RULEKIND=Width|NAME=Width_WrongType|ENABLED=TRUE|NETSCOPE=AnyNet|LAYERKIND=SameLayer|SCOPE1EXPRESSION=InNet('DPLUS')|SCOPE2EXPRESSION=All|PRIORITY=2|MINLIMIT=5mil|MAXLIMIT=10mil|IMPEDANCEPROFILEDRIVEN=TRUE|IMPEDANCEPROFILEID=${GUID_D90}`,
    `RULEKIND=DiffPairsRouting|NAME=Diff_WrongType|ENABLED=TRUE|NETSCOPE=AnyNet|LAYERKIND=SameLayer|SCOPE1EXPRESSION=InNetClass('USB')|SCOPE2EXPRESSION=All|PRIORITY=2|MINWIDTH=5mil|MAXWIDTH=10mil|MINGAP=5mil|MAXGAP=10mil|IMPEDANCEPROFILEDRIVEN=TRUE|IMPEDANCEPROFILEID=${GUID_S50}`,
    "RULEKIND=Width|NAME=Width_MissingProf|ENABLED=TRUE|NETSCOPE=AnyNet|LAYERKIND=SameLayer|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|PRIORITY=3|MINLIMIT=6mil|MAXLIMIT=20mil|IMPEDANCEPROFILEDRIVEN=TRUE|IMPEDANCEPROFILEID={00000000-0000-0000-0000-000000000000}"
  ].join("\r\n"), "latin1");
  const lines = D.read(rulBytes);
  const conv = WaffleAltiumRuleConversion.replaceWithSource(R.migrate(R.defaults()), lines, board);
  assert.equal(conv.converted, 5);
  const wImp = conv.set.list.find(r => r.name === "Width_Imp");
  assert.equal(wImp.impedanceProfile, GUID_S50, "case-insensitive GUID match links profile");
  assert.ok(wImp.layers["Inner 2"], "MIDLAYER1 resolves to physical Inner 2");
  assert.ok(wImp.layers["Inner 3"], "MIDLAYER2 resolves to physical Inner 3");
  assert.equal(wImp.layers["Inner 1"], undefined, "Plane Inner 1 is not targeted by MIDLAYER1");
  const wRep = conv.report.find(r => r.name === "Width_Imp");
  assert.equal(wRep.status, "supported", "linked profile rule emits no unlinked warning");
  const dRep = conv.report.find(r => r.name === "Diff_USB");
  assert.equal(dRep.status, "supported");
  assert.equal(conv.set.list.find(r => r.name === "Diff_USB").impedanceProfile, GUID_D90);
  // Incompatible profile types fall back cleanly to saved dimensions with warning.
  const wWrong = conv.set.list.find(r => r.name === "Width_WrongType");
  assert.equal(wWrong.impedanceProfile, null, "Width rule must not link to a diff profile");
  assert.equal(conv.report.find(r => r.name === "Width_WrongType").status, "partial");
  assert.match(conv.report.find(r => r.name === "Width_WrongType").reason, /saved dimensions/i);
  const dWrong = conv.set.list.find(r => r.name === "Diff_WrongType");
  assert.equal(dWrong.impedanceProfile, null, "DiffPairsRouting rule must not link to a single-ended profile");
  assert.equal(conv.report.find(r => r.name === "Diff_WrongType").status, "partial");
  const missRep = conv.report.find(r => r.name === "Width_MissingProf");
  assert.equal(missRep.status, "partial");
  assert.match(missRep.reason, /saved dimensions/i);
}

// 1b. 4-layer all-signal .stackup has empty ruleLayers and dielectric named "Plane Core" is not misclassified as Plane.
{
  const allSig4L = [
    "STACKUPVERSION=1",
    "LAYER_V8_0NAME=Top Layer|LAYER_V8_0LAYERID=16777217|LAYER_V8_0COPTHICK=1.4mil",
    "LAYER_V8_1NAME=Plane Prepreg|LAYER_V8_1DIELTYPE=2|LAYER_V8_1DIELHEIGHT=4mil|LAYER_V8_1DIELCONST=4.2",
    "LAYER_V8_2NAME=Mid1|LAYER_V8_2LAYERID=16777218|LAYER_V8_2COPTHICK=0.7mil",
    "LAYER_V8_3NAME=Plane Core|LAYER_V8_3DIELHEIGHT=40mil|LAYER_V8_3DIELCONST=4.6",
    "LAYER_V8_4NAME=Mid2|LAYER_V8_4LAYERID=16777219|LAYER_V8_4COPTHICK=0.7mil",
    "LAYER_V8_5NAME=Plane Prepreg 2|LAYER_V8_5DIELTYPE=2|LAYER_V8_5DIELHEIGHT=4mil|LAYER_V8_5DIELCONST=4.2",
    "LAYER_V8_6NAME=Bottom Layer|LAYER_V8_6LAYERID=16842751|LAYER_V8_6COPTHICK=1.4mil"
  ].join("|");
  const parsed4 = P.parse(allSig4L);
  assert.deepEqual(parsed4.ruleLayers, {}, "4-layer all-signal stackup needs no mid-layer renumbering");
  assert.deepEqual(parsed4.stackup.layers.map(l => l.type), ["Signal", "Dielectric", "Signal", "Dielectric", "Signal", "Dielectric", "Signal"]);
  assert.equal(parsed4.stackup.layers[1].dielectric, "Prepreg");
  assert.equal(parsed4.stackup.layers[3].dielectric, "Core");
  const b4 = Waffle.sheet("pcb", "Sig4");
  b4.stackup = parsed4.stackup;
  const r4 = WaffleAltiumRuleConversion.replaceWithSource(R.migrate(R.defaults()), D.read(Buffer.from(
    "RULEKIND=Width|NAME=W4|ENABLED=TRUE|NETSCOPE=AnyNet|LAYERKIND=SameLayer|SCOPE1EXPRESSION=All|SCOPE2EXPRESSION=All|PRIORITY=1|MINLIMIT=5mil|MAXLIMIT=10mil|MIDLAYER1_MAXWIDTH=6mil"
  )), b4);
  assert.ok(r4.set.list.find(r => r.name === "W4").layers["Inner 1"], "MIDLAYER1 resolves to Inner 1 when ruleLayers is absent");
}

// 2. Multi-substack rigid-flex .stackup with Coverlay, Adhesive, Stiffener, Surface Finish, CPW.
{
  const SUB_RIGID = "{AAAAAAAA-1111-2222-3333-444444444444}";
  const SUB_FLEX = "{BBBBBBBB-1111-2222-3333-444444444444}";
  const L_TOP = "{11111111-0000-0000-0000-000000000001}";
  const L_BOT = "{11111111-0000-0000-0000-000000000002}";
  const PROF_CPW = "{CCCCCCCC-1111-2222-3333-444444444444}";
  const rf = [
    "STACKUPVERSION=1",
    "LAYERMASTERSTACK_V8NAME=Rigid-Flex",
    `LAYERSUBSTACK_V8_0ID=${SUB_RIGID}`, "LAYERSUBSTACK_V8_0NAME=Rigid", "LAYERSUBSTACK_V8_0ISFLEX=False",
    `LAYERSUBSTACK_V8_1ID=${SUB_FLEX}`, "LAYERSUBSTACK_V8_1NAME=Flex Tail", "LAYERSUBSTACK_V8_1ISFLEX=True",
    // 0: Surface Finish (rigid only)
    `LAYER_V8_0NAME=ENIG`, `LAYER_V8_0_${SUB_RIGID}CONTEXT=0`, `LAYER_V8_0$LSM$Thickness=0.0001mm`,
    // 1: Top Coverlay (flex only)
    `LAYER_V8_1NAME=Top Coverlay`, `LAYER_V8_1_${SUB_FLEX}CONTEXT=0`, `LAYER_V8_1$LSM$Thickness=0.025mm`, `LAYER_V8_1$LSM$DielectricConstant=3.4`,
    // 2: Top Adhesive (flex only)
    `LAYER_V8_2NAME=Top Adhesive`, `LAYER_V8_2_${SUB_FLEX}CONTEXT=0`, `LAYER_V8_2$LSM$Thickness=0.025mm`, `LAYER_V8_2$LSM$DielectricConstant=3.6`,
    // 3: Top Copper (shared)
    `LAYER_V8_3LAYERID=16777217`, `LAYER_V8_3ID=${L_TOP}`, "LAYER_V8_3NAME=Top Layer",
    "LAYER_V8_3TYPEID={F4ECCD87-2CFB-4F37-BE50-4F3A272B4D01}", "LAYER_V8_3COPTHICK=0.035mm",
    `LAYER_V8_3_${SUB_RIGID}CONTEXT=0`, `LAYER_V8_3_${SUB_FLEX}CONTEXT=0`,
    // 4: Rigid Core (rigid only)
    "LAYER_V8_4NAME=Rigid Core", "LAYER_V8_4TYPEID={136C62EF-1FA6-4897-AE71-7E797B632B92}",
    "LAYER_V8_4DIELHEIGHT=0.8mm", "LAYER_V8_4DIELCONST=4.5", `LAYER_V8_4_${SUB_RIGID}CONTEXT=0`,
    // 5: Polyimide Core (flex only)
    "LAYER_V8_5NAME=Polyimide", "LAYER_V8_5TYPEID={136C62EF-1FA6-4897-AE71-7E797B632B92}",
    "LAYER_V8_5DIELHEIGHT=0.05mm", "LAYER_V8_5DIELCONST=3.4", "LAYER_V8_5$LSM$Material=Polyimide", `LAYER_V8_5_${SUB_FLEX}CONTEXT=0`,
    // 6: Bottom Copper (shared)
    `LAYER_V8_6LAYERID=16842751`, `LAYER_V8_6ID=${L_BOT}`, "LAYER_V8_6NAME=Bottom Layer",
    "LAYER_V8_6TYPEID={F4ECCD87-2CFB-4F37-BE50-4F3A272B4D01}", "LAYER_V8_6COPTHICK=0.035mm",
    `LAYER_V8_6_${SUB_RIGID}CONTEXT=0`, `LAYER_V8_6_${SUB_FLEX}CONTEXT=0`,
    // 7: Stiffener (flex only)
    "LAYER_V8_7NAME=FR4 Stiffener", `LAYER_V8_7_${SUB_FLEX}CONTEXT=0`, "LAYER_V8_7$LSM$Thickness=0.2mm",
    // CPW profile on flex substack
    `IMPEDANCEPROFILE_V8_0ID=${PROF_CPW}`, "IMPEDANCEPROFILE_V8_0NAME=CPW50", "IMPEDANCEPROFILE_V8_0TYPE=0",
    "IMPEDANCEPROFILE_V8_0IMPEDANCE=50ohm", "IMPEDANCEPROFILE_V8_0TOLERANCE=10%",
    `TRACEIMPEDANCE_V8_0LAYERID=${L_TOP}`, `TRACEIMPEDANCE_V8_0SUBSTACKID=${SUB_FLEX}`,
    `TRACEIMPEDANCE_V8_0PROFILEID=${PROF_CPW}`, "TRACEIMPEDANCE_V8_0TLTYPENAME=Coplanar Microstrip",
    `TRACEIMPEDANCE_V8_0BOTREFID=${L_BOT}`, "TRACEIMPEDANCE_V8_0WIDTH=0.2mm", "TRACEIMPEDANCE_V8_0CLEARANCETOPLANE=0.15mm"
  ].join("|");
  const parsed = P.parse(rf);
  assert.equal(parsed.stackup.main.name, "Rigid");
  assert.equal(parsed.stackup.main.flex, false);
  assert.equal(parsed.stackup.substacks.length, 1);
  assert.equal(parsed.stackup.substacks[0].name, "Flex Tail");
  assert.equal(parsed.stackup.substacks[0].flex, true);
  assert.deepEqual(parsed.stackup.substacks[0].layers.map(l => l.type),
    ["Coverlay", "Adhesive", "Signal", "Dielectric", "Signal", "Stiffener"]);
  assert.equal(parsed.stackup.layers[0].type, "Surface Finish");
  const cpw = parsed.stackup.impedanceProfiles[0];
  assert.equal(cpw.type, "cpw");
  assert.equal(cpw.stack, SUB_FLEX);
  close(cpw.layers.Top.ground, 0.15, 1e-6);
}

// 3. Pre-LSM2.0 V8 stackup without TYPEID, including Paste, Mechanical 1..28, Component/Solder Side, and Internal Planes.
{
  const preLsm = [
    "STACKUPVERSION=1",
    "LAYER_V8_0NAME=Top Paste|LAYER_V8_0LAYERID=16973832|LAYER_V8_0USEDBYPRIMS=TRUE",
    "LAYER_V8_1NAME=Top Overlay|LAYER_V8_1LAYERID=16973830|LAYER_V8_1USEDBYPRIMS=TRUE",
    "LAYER_V8_2NAME=Top Solder|LAYER_V8_2LAYERID=16973834|LAYER_V8_2DIELTYPE=3|LAYER_V8_2DIELCONST=3.5|LAYER_V8_2DIELHEIGHT=0.01016mm|LAYER_V8_2DIELMATERIAL=Solder Resist",
    "LAYER_V8_3NAME=Component Side|LAYER_V8_3LAYERID=16777217|LAYER_V8_3COPTHICK=0.035mm|LAYER_V8_3COMPONENTPLACEMENT=1",
    "LAYER_V8_4NAME=Dielectric 1|LAYER_V8_4LAYERID=17039361|LAYER_V8_4DIELTYPE=1|LAYER_V8_4DIELCONST=4.5|LAYER_V8_4DIELHEIGHT=0.2mm|LAYER_V8_4DIELMATERIAL=FR-4",
    "LAYER_V8_5NAME=Ground Plane|LAYER_V8_5LAYERID=16842753|LAYER_V8_5COPTHICK=0.018mm|LAYER_V8_5PULLBACKDISTANCE=0.508mm",
    "LAYER_V8_6NAME=Dielectric 3|LAYER_V8_6LAYERID=17039362|LAYER_V8_6DIELTYPE=2|LAYER_V8_6DIELCONST=4.5|LAYER_V8_6DIELHEIGHT=1.1mm|LAYER_V8_6DIELMATERIAL=FR-4",
    "LAYER_V8_7NAME=Power Plane|LAYER_V8_7LAYERID=16842754|LAYER_V8_7COPTHICK=0.018mm|LAYER_V8_7PULLBACKDISTANCE=0.508mm",
    "LAYER_V8_8NAME=Dielectric 4|LAYER_V8_8LAYERID=17039363|LAYER_V8_8DIELTYPE=1|LAYER_V8_8DIELCONST=4.5|LAYER_V8_8DIELHEIGHT=0.2mm|LAYER_V8_8DIELMATERIAL=FR-4",
    "LAYER_V8_9NAME=Solder Side|LAYER_V8_9LAYERID=16842751|LAYER_V8_9COPTHICK=0.035mm|LAYER_V8_9COMPONENTPLACEMENT=2",
    "LAYER_V8_10NAME=Bottom Solder|LAYER_V8_10LAYERID=16973835|LAYER_V8_10DIELTYPE=3|LAYER_V8_10DIELCONST=3.5|LAYER_V8_10DIELHEIGHT=0.01016mm|LAYER_V8_10DIELMATERIAL=Solder Resist",
    "LAYER_V8_11NAME=Bottom Overlay|LAYER_V8_11LAYERID=16973831|LAYER_V8_11USEDBYPRIMS=TRUE",
    "LAYER_V8_12NAME=Bottom Paste|LAYER_V8_12LAYERID=16973833|LAYER_V8_12USEDBYPRIMS=TRUE"
  ];
  for (let m = 1; m <= 28; m++) {
    preLsm.push(`LAYER_V8_${12 + m}NAME=Mechanical ${m}|LAYER_V8_${12 + m}LAYERID=${16908288 + m}|LAYER_V8_${12 + m}MECHENABLED=${m === 1 ? "True" : "False"}`);
  }
  const parsed = P.parse(preLsm.join("|"));
  assert.equal(parsed.summary.copperCount, 4);
  assert.deepEqual(
    parsed.stackup.layers.filter(l => l.type === "Signal" || l.type === "Plane").map(l => ({key: l.key, type: l.type, name: l.name})),
    [
      {key: "Top", type: "Signal", name: "Component Side"},
      {key: "Inner 1", type: "Plane", name: "Ground Plane"},
      {key: "Inner 2", type: "Plane", name: "Power Plane"},
      {key: "Bottom", type: "Signal", name: "Solder Side"}
    ]
  );
  assert.deepEqual(parsed.ruleLayers, {"Inner 1": null, "Inner 2": null});
  close(parsed.summary.totalThicknessMm, 0.01016 * 2 + 0.035 * 2 + 0.018 * 2 + 0.2 * 2 + 1.1, 1e-6);
}

// DIELTYPE 4 is a flexible film: a coverlay outside the copper, the core between copper layers.
{
  const layer = (i, name, id, fields) => `LAYER_V8_${i}NAME=${name}|LAYER_V8_${i}LAYERID=${id}|` + fields.split("|").map(f => `LAYER_V8_${i}${f}`).join("|");
  const film = "DIELTYPE=4|DIELHEIGHT=0.025mm|DIELMATERIAL=Polyimide|DIELCONST=3.4";
  const {stackup} = P.parse(["STACKUPVERSION=1", layer(0, "Top Solder", 16973834, film), layer(1, "Top Layer", 16777217, "COPTHICK=0.018mm"),
    layer(2, "Dielectric 1", 17039361, film), layer(3, "Bottom Layer", 16842751, "COPTHICK=0.018mm")].join("|"));
  assert.deepEqual(stackup.layers.map(l => [l.type, l.dielectric, l.material]),
    [["Coverlay", undefined, "Polyimide"], ["Signal", undefined, "Copper"], ["Dielectric", "Core", "Polyimide"], ["Signal", undefined, "Copper"]]);
}

// 4. Error handling.
assert.throws(() => P.parse(""), /No Altium V8 stackup records/);
assert.throws(() => P.parse("STACKUPVERSION=1|LAYERMASTERSTACK_V8NAME=Empty"), /No layers found/);
assert.throws(() => P.parse("STACKUPVERSION=1|LAYER_V8_0NAME=Top|LAYER_V8_0LAYERID=16777217|LAYER_V8_0COPTHICK=1.4mil"), /at least two copper/);
assert.throws(() => P.parse(12345), /Invalid Altium stackup input/);

console.log("PASS Altium V8 .stackup parser, rigid-flex substacks, drill pairs and .RUL impedance GUID linking");
