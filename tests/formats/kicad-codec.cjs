"use strict";
// Shared bidirectional KiCad S-expression codec tests (WaffleKiCadRecords).
// Runs under Node and under the JSC shim (scripts/test-jsc.sh).
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const f of ["model", "sexpr", "kicad-records", "pcb-appearance", "kicad-export", "kicad-schematic", "import-kicad", "library-pairing", "library-import-kicad"]) {
  require(appFile(f + ".js"));
}

const KR = globalThis.WaffleKiCadRecords;
const S = globalThis.WaffleSexpr;

// ------------------------------------------------------------------ 1. S-expression formatting primitives
{
  assert.equal(KR.r4(1.23456), 1.2346);
  assert.ok(Object.is(KR.r4(-0.00001), 0), "r4 avoids -0");
  assert.equal(KR.r6(1.2345678), 1.234568);
  assert.ok(Object.is(KR.r6(-0.0000001), 0), "r6 avoids -0");
  assert.equal(KR.n(2.54), "2.54");
  assert.equal(KR.n(-0), "0");
  assert.throws(() => KR.n(2147.483648), /2147\.483647/);
  assert.throws(() => KR.n(-2147.5), /2147\.483647/);
  assert.throws(() => KR.n(NaN), /2147\.483647/);
  assert.throws(() => KR.n(Infinity), /2147\.483647/);

  assert.equal(KR.q('a"b\\c\nd\te\x01f'), '"a\\"b\\\\c\\nd\\te f"');
  assert.equal(KR.q(null), '""');
  assert.equal(KR.atom("F.Cu"), "F.Cu");
  assert.equal(KR.atom("hello world"), '"hello world"');
  assert.equal(KR.atom(""), '""');
  assert.equal(KR.atom(3.5), "3.5");
  assert.equal(KR.atom("#PWR"), '"#PWR"', "leading # must be quoted");
  assert.equal(KR.atom("a#b"), '"a#b"', "embedded # must be quoted");
  assert.equal(KR.atom("a\x01b"), '"a b"', "ASCII control chars must be quoted");
  assert.equal(KR.atom("\x1f"), '" "', "unit separator control char must be quoted");

  assert.equal(KR.node("pad", KR.q("1"), "smd", null, false, "", ["(size 1 2)", undefined]), '(pad "1" smd (size 1 2))');
  assert.equal(KR.xy([1.5, -2.25]), "(xy 1.5 -2.25)");
  assert.equal(KR.pts([[0, 0], [1, 2]]), "(pts (xy 0 0) (xy 1 2))");

  assert.equal(KR.at([1, 2]), "(at 1 2)");
  assert.equal(KR.at([1, 2], 90), "(at 1 2 270)");
  assert.equal(KR.at([1, 2], -90), "(at 1 2 90)");
  assert.equal(KR.at([1, 2], 0, {alwaysAngle: true, rawAngle: true, precision: 4}), "(at 1 2 0)");
  assert.equal(KR.at([1, 2], "45.125", {alwaysAngle: true, rawAngle: true, precision: 4}), "(at 1 2 45.125)");

  assert.equal(KR.stroke(0.15, "solid"), "(stroke (width 0.15) (type solid))");
  assert.equal(KR.fill("background"), "(fill (type background))");
  assert.equal(KR.fill("solid", {flat: true}), "(fill solid)");
  assert.equal(KR.fill(null, {color: "0 0 0 0"}), "(fill (color 0 0 0 0))");

  // Round-trip fillOn, strokeWidth, textSize, hidden, lockedOf through WaffleSexpr.parse
  for (const [expr, expectedFill] of [
    ["(rect (fill solid))", true],
    ["(rect (fill yes))", true],
    ["(rect (fill (type background)))", true],
    ["(rect (fill (type outline)))", true],
    ["(rect (fill (type none)))", false],
    ["(rect (fill none))", false],
    ["(rect)", false]
  ]) {
    assert.equal(KR.fillOn(S.parse(expr)), expectedFill, expr);
  }
  assert.equal(KR.strokeWidth(S.parse("(line " + KR.stroke(0.254, "solid") + ")")), 0.254);
  assert.equal(KR.strokeWidth(S.parse("(line (width 0.12))")), 0.12);

  const effStr = KR.effects({size: 1.5, fontWidth: 1.2, thickness: 0.2, face: "Inter", bold: true, italic: true, justify: "left bottom", hide: true});
  const effNode = S.parse("(text \"hi\" " + effStr + ")");
  assert.equal(KR.textSize(effNode), 1.5);
  assert.equal(KR.hidden(effNode), true);

  const propStr = KR.property("Reference", "U", [0, 5.08], 0, 1.27, false);
  const propNode = S.parse(propStr);
  assert.equal(propNode[0], "property");
  assert.equal(propNode[1], "Reference");
  assert.equal(propNode[2], "U");
  assert.equal(KR.hidden(propNode), false);

  const fpPropStr = KR.property("Datasheet", "https://example.org", [0, 0], {layer: "F.Fab", size: 1, thickness: 0.15, hide: true, hideStyle: "prop", uuid: KR.uid("test/prop")});
  const fpPropNode = S.parse(fpPropStr);
  assert.equal(KR.hidden(fpPropNode), true);
  assert.equal(S.val(fpPropNode, "layer"), "F.Fab");

  assert.equal(KR.locked(false), "");
  assert.equal(KR.locked(true), "locked");
  assert.equal(KR.locked(true, {version: 8}), "(locked yes)");
  assert.equal(KR.lockedOf(S.parse("(segment locked (start 0 0))")), true);
  assert.equal(KR.lockedOf(S.parse("(segment (locked) (start 0 0))")), true);
  assert.equal(KR.lockedOf(S.parse("(segment (locked yes) (start 0 0))")), true);
  assert.equal(KR.lockedOf(S.parse("(segment (locked no) (start 0 0))")), false);
  assert.equal(KR.lockedOf(S.parse('(footprint "locked" (layer "F.Cu"))'), 2), false, "footprint named locked is not locked");
  assert.deepEqual(KR.lockFields(S.parse("(via (locked yes))")), {locked: true});
  assert.deepEqual(KR.lockFields(S.parse("(via)")), {});
}

// ------------------------------------------------------------------ 2. Bidirectional KiCad 7+ string escaping & overbar
{
  for (const [token, ch] of Object.entries(KR.ESCAPES)) {
    const escaped = KR.escapeString(ch);
    assert.equal(escaped, "{" + token + "}", "escape " + token);
    assert.equal(KR.unescapeString(escaped), ch, "unescape " + token);
  }
  const samples = [
    "VPP/MCLR",
    'a"b\'c<d>e\\f/g|h,i:j k$l\tm\nn{o}',
    "literal{slash}token",
    "plain_net_123",
    ""
  ];
  for (const sample of samples) {
    assert.equal(KR.unescapeString(KR.escapeString(sample)), sample, "round-trip escape: " + sample);
  }
  assert.equal(KR.stripOverbar("~{RESET}"), "RESET");
  assert.equal(KR.wrapOverbar("CS"), "~{CS}");
  assert.equal(KR.stripOverbar(KR.wrapOverbar("nIRQ")), "nIRQ");
  assert.equal(KR.plain("~{VPP{slash}MCLR}"), "VPP/MCLR");
}

// ------------------------------------------------------------------ 3. Bidirectional angles & coordinates
{
  const angles = [0, 15, 45, 90, 135, 180, -180, -135, -90, -45, 225, 270, 315, 360, 450, -450];
  for (const a of angles) {
    const k = KR.waffleAngleToKiCad(a);
    assert.ok(k >= 0 && k < 360, "KiCad angle in [0, 360): " + k);
    assert.equal(KR.kicadAngleToWaffle(k), KR.normAngle(a), "waffle -> kicad -> waffle for " + a);
    const w = KR.kicadAngleToWaffle(a);
    assert.ok(w > -180 && w <= 180, "Waffle angle in (-180, 180]: " + w);
    assert.equal(KR.waffleAngleToKiCad(w), KR.n360(a), "kicad -> waffle -> kicad for " + a);
  }
  assert.deepEqual(KR.symPointFromKiCad([2.54, -5.08]), [2.54, 5.08]);
  assert.deepEqual(KR.symPointToKiCad(KR.symPointFromKiCad([2.54, -5.08])), [2.54, -5.08]);
}

// ------------------------------------------------------------------ 4. Bidirectional KiCad <-> Waffle layer table
{
  const pairs = [
    ["F.Cu", "Top"], ["B.Cu", "Bottom"],
    ["F.SilkS", "Silk"], ["B.SilkS", "Bottom silk"],
    ["F.Mask", "Top mask"], ["B.Mask", "Bottom mask"],
    ["F.Paste", "Top paste"], ["B.Paste", "Bottom paste"],
    ["F.Fab", "Mechanical 13"], ["B.Fab", "Mechanical 14"],
    ["F.CrtYd", "Mechanical 15"], ["B.CrtYd", "Mechanical 16"],
    ["F.Adhes", "Mechanical 17"], ["B.Adhes", "Mechanical 18"],
    ["Edge.Cuts", "Edge.Cuts"],
    ["Dwgs.User", "Mechanical"], ["Cmts.User", "Drill drawing"],
    ["Eco1.User", "Mechanical 11"], ["Eco2.User", "Mechanical 12"],
    ["Margin", "Mechanical 19"],
    ["*.Cu", "Multi"]
  ];
  for (let i = 1; i <= 30; i++) pairs.push(["In" + i + ".Cu", "Inner " + i]);
  // Mechanical 1 is the board outline's layer and is never plotted as artwork, so User.1 is Mechanical 32.
  for (let i = 1; i <= 22; i++) pairs.push(["User." + i, "Mechanical " + (i === 1 ? 32 : i <= 10 ? i : i + 9)]);

  for (const [kLayer, wLayer] of pairs) {
    assert.equal(KR.kicadLayerToWaffle(kLayer), wLayer, "kicad -> waffle: " + kLayer);
    assert.equal(KR.waffleLayerToKiCad(wLayer), kLayer, "waffle -> kicad: " + wLayer);
  }
  // KiCad 8+ long aliases map cleanly to Waffle
  assert.equal(KR.kicadLayerToWaffle("F.Silkscreen"), "Silk");
  assert.equal(KR.kicadLayerToWaffle("B.Silkscreen"), "Bottom silk");
  assert.equal(KR.kicadLayerToWaffle("F.Courtyard"), "Mechanical 15");
  assert.equal(KR.kicadLayerToWaffle("B.Courtyard"), "Mechanical 16");
  assert.equal(KR.kicadLayerToWaffle("User.Drawings"), "Mechanical");
  assert.equal(KR.kicadLayerToWaffle("User.45"), "Mechanical 31", "User layers past the last mechanical layer share one");
  assert.equal(KR.kicadLayerToWaffle("F.Fabrication"), "Mechanical 13");
  assert.equal(KR.kicadLayerToWaffle("User.Comments"), "Drill drawing");
  assert.equal(KR.kicadLayerToWaffle("F&B.Cu"), "Multi");
  // Option flags
  assert.equal(KR.kicadLayerToWaffle("Edge.Cuts", {edgeCuts: false}), null);
  assert.equal(KR.waffleLayerToKiCad("Mechanical 13", {technical: false}), null);
  assert.equal(KR.waffleLayerToKiCad("Multi", {wildcards: false}), null);
  // Wildcard expansion
  assert.deepEqual(KR.expandLayerWildcard("*.Cu", ["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"]), ["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"]);
  assert.deepEqual(KR.expandLayerWildcard("F&B.Cu"), ["F.Cu", "B.Cu"]);
  assert.deepEqual(KR.expandLayerWildcard("*.Mask"), ["F.Mask", "B.Mask"]);
  assert.deepEqual(KR.expandLayerWildcard("*.Paste"), ["F.Paste", "B.Paste"]);
  assert.equal(KR.isKiCadCopperLayer("F.Cu"), true);
  assert.equal(KR.isKiCadCopperLayer("In30.Cu"), true);
  assert.equal(KR.isKiCadCopperLayer("In31.Cu"), false);
  assert.equal(KR.isKiCadCopperLayer("*.Cu"), false);
  assert.equal(KR.isWaffleCopperLayer("Inner 12"), true);
  assert.equal(KR.isWaffleCopperLayer("Silk"), false);
}

// ------------------------------------------------------------------ 5. Bidirectional pad types & shapes
{
  for (const type of KR.PAD_TYPES) {
    const info = KR.kicadPadTypeToWaffle(type);
    assert.equal(info.type, type);
    const padObj = type === "thru_hole" ? {drill: 0.8, plated: true}
      : type === "np_thru_hole" ? {drill: 2.2, plated: false}
      : type === "connect" ? {drill: 0, kicadPadType: "connect"}
      : {drill: 0};
    assert.equal(KR.wafflePadTypeToKiCad(padObj), type, "pad type round-trip: " + type);
  }
  assert.equal(KR.kicadPadShapeToWaffle("circle"), "round");
  assert.equal(KR.kicadPadShapeToWaffle("rect"), "rect");
  assert.equal(KR.kicadPadShapeToWaffle("oval"), "oval");
  assert.equal(KR.kicadPadShapeToWaffle("roundrect"), "roundrect");
  assert.equal(KR.kicadPadShapeToWaffle("custom", {preserveSpecial: true}), "custom");
  assert.equal(KR.kicadPadShapeToWaffle("trapezoid", {preserveSpecial: true}), "trapezoid");

  assert.equal(KR.wafflePadShapeToKiCad("round", 1, 1), "circle");
  assert.equal(KR.wafflePadShapeToKiCad("round", 2, 1), "oval");
  assert.equal(KR.wafflePadShapeToKiCad("oval", 2, 1), "oval");
  assert.equal(KR.wafflePadShapeToKiCad("rect", 1, 2), "rect");
  assert.equal(KR.wafflePadShapeToKiCad("roundrect", 1, 2), "roundrect");
  assert.equal(KR.wafflePadShapeToKiCad("custom", 1, 2), "custom");
  assert.equal(KR.wafflePadShapeToKiCad("trapezoid", 1, 2), "trapezoid");

  // Parametric pad recognition
  const trap = KR.parametricPad([[-1, 0.7], [1, 0.3], [1, -0.3], [-1, -0.7]]);
  assert.equal(trap.shape, "trapezoid");
  assert.match(trap.extra, /rect_delta 0\.4 0/);
  const chamf = KR.parametricPad([[-1, -0.7], [-0.7, -1], [1, -1], [1, 1], [-1, 1]]);
  assert.equal(chamf.shape, "roundrect");
  assert.match(chamf.extra, /\(chamfer top_left\)/);
  // KiCad's chamfered pad is a roundrect with a chamfer; its other corners keep their radius.
  const chamferPad = extra => WaffleLibraryImportKiCad.readFootprint('(footprint "P" (version 20240108) (layer "F.Cu") (pad "1" smd roundrect (at 0 0) (size 2 1) (layers "F.Cu") ' + extra + "))", {file: "P.kicad_mod"}).def.footprint.pads[0];
  assert.deepEqual(chamferPad("(roundrect_rratio 0) (chamfer_ratio 0.25) (chamfer top_left)").poly, [[-1, -.25], [-.75, -.5], [1, -.5], [1, .5], [-1, .5]]);
  const rounded = chamferPad("(roundrect_rratio 0.2) (chamfer_ratio 0.25) (chamfer top_left)").poly;
  assert.ok(rounded.some(p => p[0] === -1 && p[1] === -.25) && !rounded.some(p => p[0] === 1 && p[1] === .5), "one corner cut, three rounded");
}

// ------------------------------------------------------------------ 6. Bidirectional pin electrical types (12) & graphic styles (9)
{
  assert.equal(KR.PIN_ELECTRICAL_TYPES.length, 12);
  for (const kType of KR.PIN_ELECTRICAL_TYPES) {
    const wPin = KR.kicadPinElectricalToWaffle(kType);
    assert.ok(Number.isInteger(wPin.electrical) && wPin.electrical >= 0 && wPin.electrical <= 7, "code in 0..7 for " + kType);
    assert.equal(wPin.kicadElectrical, kType);
    assert.equal(KR.wafflePinElectricalToKiCad(wPin), kType, "electrical round-trip: " + kType);
  }
  // Numeric codes without kicadElectrical hint
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6, 7].map(c => KR.wafflePinElectricalToKiCad(c)),
    ["input", "bidirectional", "output", "open_collector", "passive", "tri_state", "open_emitter", "power_in"]
  );
  assert.equal(KR.wafflePinElectricalToKiCad(undefined), "unspecified");
  assert.equal(KR.wafflePinElectricalToKiCad("power_out"), "power_out");
  assert.equal(KR.wafflePinElectricalToKiCad("open_drain"), "open_collector");

  assert.equal(KR.PIN_GRAPHIC_STYLES.length, 9);
  for (const style of KR.PIN_GRAPHIC_STYLES) {
    assert.equal(KR.kicadPinStyleToWaffle(style), style);
    assert.equal(KR.wafflePinStyleToKiCad(style), style);
    assert.equal(KR.wafflePinStyleToKiCad({kicadPinStyle: style}), style);
  }
  assert.equal(KR.wafflePinStyleToKiCad({clock: true}), "clock");
  assert.equal(KR.wafflePinStyleToKiCad({inverted: true}), "inverted");
  assert.equal(KR.wafflePinStyleToKiCad({clock: true, inverted: true}), "inverted_clock");
  assert.equal(KR.wafflePinStyleToKiCad({}), "line");

  assert.equal(KR.kicadLabelShapeToWaffle("input"), "input");
  assert.equal(KR.kicadLabelShapeToWaffle("tri_state"), "bidirectional");
  assert.equal(KR.waffleLabelShapeToKiCad("output"), "output");
  assert.equal(KR.waffleLabelShapeToKiCad("unspecified"), "passive");
}

// ------------------------------------------------------------------ 7. Deterministic UUIDv5 shared across KiCad modules
{
  const u1 = KR.uid("doc1\u001fitem1/pad/0");
  const u2 = KR.uid("doc1\u001fitem1/pad/0");
  const u3 = KR.uid("doc1\u001fitem1/pad/1");
  assert.equal(u1, u2, "UUIDv5 is deterministic");
  assert.notEqual(u1, u3, "distinct keys produce distinct UUIDs");
  assert.match(u1, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/, "valid RFC 4122 UUIDv5");
  assert.equal(globalThis.WaffleKiCad.uid, KR.uid, "WaffleKiCad shares WaffleKiCadRecords.uid");
  assert.equal(globalThis.WaffleKiCad.quote, KR.q, "WaffleKiCad shares WaffleKiCadRecords.q");
}

// ------------------------------------------------------------------ 8. Round-2 C7: linear/quadratic-bounded globMatch & ReDoS protection
{
  const LI = globalThis.WaffleLibraryImportKiCad;
  assert.equal(typeof LI.globMatch, "function", "C7: globMatch exposed");
  assert.equal(LI.globMatch("SOIC*8*", "soic-8_3.9x4.9mm"), true, "C7: case-insensitive wildcard match");
  assert.equal(LI.globMatch("R_0?05*", "R_0605_1612"), true, "C7: single-char ? match");
  assert.equal(LI.globMatch("R_0?05*", "R_0603_1608"), false, "C7: single-char ? mismatch");
  assert.equal(LI.globMatch("a.*b[0]+$", "A.*B[0]+$"), true, "C7: regex metacharacters treated literally");
  assert.equal(LI.globMatch("a.*b", "axxb"), false, "C7: dot is literal, not regex wildcard");
  assert.equal(LI.globMatch("Package_SO:SOIC*8*", "Package_SO:SOIC-8"), true, "C7: library:footprint glob");
  assert.equal(LI.globMatch("***", "anything"), true, "C7: collapsed stars");
  assert.equal(LI.globMatch("", ""), true, "C7: empty matches empty");
  assert.equal(LI.globMatch("", "x"), false, "C7: empty does not match non-empty");

  // ReDoS regression: exponential pattern under backtracking RegExp must finish in < 50ms
  const evilPattern = "*a".repeat(25) + "*b";
  const evilText = "a".repeat(100) + "c";
  const t0 = Date.now();
  const matched = LI.globMatch(evilPattern, evilText);
  const dt = Date.now() - t0;
  assert.equal(matched, false, "C7: ReDoS input does not match");
  assert.ok(dt < 50, "C7: globMatch ReDoS regression finished in " + dt + "ms (< 50ms)");

  // End-to-end pair() with pathological ki_fp_filters + >64 filters + >256-char filter
  const longFilter = "A".repeat(300);
  const manyFilters = [evilPattern, longFilter, ...Array.from({length: 80}, (_, i) => "NO_MATCH_" + i), "MATCH_AFTER_CAP*"];
  const symText = [
    '(kicad_symbol_lib (version 20231120) (generator "test")',
    '  (symbol "EvilPart"',
    '    (property "Reference" "U" (at 0 0 0) (effects (font (size 1.27 1.27))))',
    '    (property "Value" "EvilPart" (at 0 0 0) (effects (font (size 1.27 1.27))))',
    '    (property "Footprint" "" (at 0 0 0) (effects (font (size 1.27 1.27))))',
    '    (property "ki_fp_filters" "' + manyFilters.join(" ") + '" (at 0 0 0) (effects (font (size 1.27 1.27))))',
    '    (symbol "EvilPart_1_1" (pin passive line (at 0 0 0) (length 2.54) (name "1") (number "1")))',
    '  )',
    ')'
  ].join("\n");
  const modText = name => '(footprint "' + name + '" (version 20240108) (layer "F.Cu") (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu" "F.Paste" "F.Mask")))';
  const p0 = Date.now();
  const paired = LI.pair([
    {name: "evil.kicad_sym", text: symText},
    {name: evilText + ".kicad_mod", text: modText(evilText)},
    {name: longFilter + ".kicad_mod", text: modText(longFilter)},
    {name: "MATCH_AFTER_CAP_1.kicad_mod", text: modText("MATCH_AFTER_CAP_1")}
  ]);
  const pdt = Date.now() - p0;
  assert.ok(pdt < 50, "C7: pair() with pathological ki_fp_filters finished in " + pdt + "ms (< 50ms)");
  const evilDef = paired.library.find(d => d.name === "EvilPart");
  assert.ok(evilDef && !evilDef.footprint, "C7: oversized (>256) and beyond-cap (>64) filters are ignored");
}

console.log("PASS KiCad bidirectional codec: S-expr primitives, escaping, angles, layers, pads, 12 pin electrical types, 9 pin styles, UUIDv5 and ReDoS-safe globMatch");
