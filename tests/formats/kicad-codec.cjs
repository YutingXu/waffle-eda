"use strict";
// The parts of the shared KiCad codec (WaffleKiCadRecords) that a whole import or export does not reach one by one:
// number and string limits, the older spellings KiCad files use, the layer table, parametric pads and footprint filters.
// Runs under Node and under the JSC shim (scripts/test-jsc.sh).
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const f of ["model", "sexpr", "import-formats", "kicad-records", "pcb-appearance", "import-kicad", "library-pairing", "library-import-kicad"]) {
  require(appFile(f + ".js"));
}

const KR = globalThis.WaffleKiCadRecords;
const S = globalThis.WaffleSexpr;

// ------------------------------------------------------------------ 1. records
{
  assert.equal(KR.r4(1.23456), 1.2346);
  assert.ok(Object.is(KR.r4(-0.00001), 0), "r4 avoids -0");
  assert.equal(KR.n(2.54), "2.54");
  assert.equal(KR.n(-0), "0");
  assert.throws(() => KR.n(2147.483648), /2147\.483647/);
  assert.throws(() => KR.n(-2147.5), /2147\.483647/);
  assert.throws(() => KR.n(NaN), /2147\.483647/);
  assert.throws(() => KR.n(Infinity), /2147\.483647/);

  assert.equal(KR.q('a"b\\c\nd\te\x01f'), '"a\\"b\\\\c\\nd\\te f"');
  assert.equal(KR.q(null), '""');
  assert.equal(KR.at([1, 2], 90), "(at 1 2 270)");
  assert.equal(KR.at([1, 2], 0, {precision: 4}), "(at 1 2 0)");

  for (const [expr, expectedFill] of [
    ["(rect (fill solid))", true],
    ["(rect (fill yes))", true],
    ["(rect (fill (type background)))", true],
    ["(rect (fill (type outline)))", true],
    ["(rect (fill (type color) (color 1 2 3 1)))", true],
    ["(rect (fill (type none)))", false],
    ["(rect (fill none))", false],
    ["(rect)", false]
  ]) {
    assert.equal(KR.fillOn(S.parse(expr)), expectedFill, expr);
  }
  assert.equal(KR.strokeWidth(S.parse("(line " + KR.stroke(0.254, "solid") + ")")), 0.254);
  assert.equal(KR.strokeWidth(S.parse("(line (width 0.12))")), 0.12);

  assert.equal(KR.lockedOf(S.parse("(segment locked (start 0 0))")), true);
  assert.equal(KR.lockedOf(S.parse("(segment (locked) (start 0 0))")), true);
  assert.equal(KR.lockedOf(S.parse("(segment (locked yes) (start 0 0))")), true);
  assert.equal(KR.lockedOf(S.parse("(segment (locked no) (start 0 0))")), false);
  assert.equal(KR.lockedOf(S.parse('(footprint "locked" (layer "F.Cu"))'), 2), false, "footprint named locked is not locked");
}

// ------------------------------------------------------------------ 2. names with KiCad's escapes and overbars
{
  assert.equal(KR.unescapeString("a{dblquote}b{quote}c{lt}d{gt}e{backslash}f{slash}g{bar}h{comma}i{colon}j{space}k{dollar}l{tab}m{return}n{brace}o{other}"),
    'a"b\'c<d>e\\f/g|h,i:j k$l\tm\nn{o{other}');
  assert.equal(KR.plain("~{VPP{slash}MCLR}"), "VPP/MCLR");
}

// ------------------------------------------------------------------ 3. layer names
{
  const pairs = [
    ["F.Cu", "Top"], ["B.Cu", "Bottom"],
    ["F.SilkS", "Silk"], ["B.SilkS", "Bottom silk"],
    ["F.Mask", "Top mask"], ["B.Mask", "Bottom mask"],
    ["F.Paste", "Top paste"], ["B.Paste", "Bottom paste"],
    ["F.Fab", "Mechanical 13"], ["B.Fab", "Mechanical 14"],
    ["F.CrtYd", "Mechanical 15"], ["B.CrtYd", "Mechanical 16"],
    ["F.Adhes", "Mechanical 17"], ["B.Adhes", "Mechanical 18"],
    ["Dwgs.User", "Mechanical"], ["Cmts.User", "Drill drawing"],
    ["Eco1.User", "Mechanical 11"], ["Eco2.User", "Mechanical 12"],
    ["Margin", "Mechanical 19"]
  ];
  for (let i = 1; i <= 30; i++) pairs.push(["In" + i + ".Cu", "Inner " + i]);
  // Mechanical 1 is the board outline's layer and is never plotted as artwork, so User.1 is Mechanical 32.
  for (let i = 1; i <= 22; i++) pairs.push(["User." + i, "Mechanical " + (i === 1 ? 32 : i <= 10 ? i : i + 9)]);

  for (const [kLayer, wLayer] of pairs) {
    assert.equal(KR.kicadLayerToWaffle(kLayer), wLayer, "kicad -> waffle: " + kLayer);
    assert.equal(KR.waffleLayerToKiCad(wLayer), kLayer, "waffle -> kicad: " + wLayer);
  }
  // The long names newer KiCad versions write, and User layers past the last mechanical layer, which share one.
  for (const [long, wLayer] of Object.entries({"F.Silkscreen": "Silk", "B.Silkscreen": "Bottom silk", "F.Courtyard": "Mechanical 15", "B.Courtyard": "Mechanical 16",
    "F.Fabrication": "Mechanical 13", "B.Fabrication": "Mechanical 14", "F.Adhesive": "Mechanical 17", "B.Adhesive": "Mechanical 18", "User.Drawings": "Mechanical",
    "User.Comments": "Drill drawing", "User.Eco1": "Mechanical 11", "User.Eco2": "Mechanical 12", "User.Margin": "Mechanical 19", "User.45": "Mechanical 31"})) assert.equal(KR.kicadLayerToWaffle(long), wLayer, long);
  assert.deepEqual(["Edge.Cuts", "Drill guide", "Nothing"].map(l => KR.waffleLayerToKiCad(l)), ["Edge.Cuts", "Cmts.User", null]);
  assert.equal(KR.waffleLayerToKiCad("Mechanical 13", {technical: false}), null);
  assert.deepEqual(KR.expandLayerWildcard("*.Cu", ["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"]), ["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"]);
  assert.deepEqual(KR.expandLayerWildcard("F&B.Cu"), ["F.Cu", "B.Cu"]);
  for (const [any, own] of [["Mask", "Mask"], ["Paste", "Paste"], ["SilkS", "SilkS"], ["Silkscreen", "SilkS"], ["Fab", "Fab"], ["CrtYd", "CrtYd"], ["Courtyard", "CrtYd"],
    ["Adhes", "Adhes"], ["Adhesive", "Adhes"]]) assert.deepEqual(KR.expandLayerWildcard("*." + any), ["F." + own, "B." + own]);
  assert.equal(KR.isKiCadCopperLayer("F.Cu"), true);
  assert.equal(KR.isKiCadCopperLayer("In30.Cu"), true);
  assert.equal(KR.isKiCadCopperLayer("In31.Cu"), false);
  assert.equal(KR.isKiCadCopperLayer("*.Cu"), false);
  assert.equal(KR.isWaffleCopperLayer("Inner 12"), true);
  assert.equal(KR.isWaffleCopperLayer("Silk"), false);
}

// ------------------------------------------------------------------ 4. pads KiCad has a shape for
{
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

// ------------------------------------------------------------------ 5. pins and labels
{
  // A pin without KiCad's own type or style: from its code, a type written in words, and its clock and inverted marks.
  for (const [electrical, want] of [[3, "open_collector"], ["3", "open_collector"], ["power_out", "power_out"], ["Open drain", "unspecified"], ["open_drain", "open_collector"], [undefined, "unspecified"]])
    assert.equal(KR.wafflePinElectricalToKiCad({electrical}), want, String(electrical));
  for (const [pin, want] of [[{clock: true}, "clock"], [{inverted: true}, "inverted"], [{clock: true, inverted: true}, "inverted_clock"], [{}, "line"]]) assert.equal(KR.wafflePinStyleToKiCad(pin), want);
  const shapes = ["input", "output", "bidirectional", "tri_state", "passive"];
  const [sheet] = WaffleImportFormats.readSet([{name: "labels.kicad_sch", bytes: new TextEncoder().encode("(kicad_sch (version 20231120) " +
    shapes.map((s, i) => '(global_label "' + s + '" (shape ' + s + ") (at " + 10 * i + " 0 0))").join(" ") + ")")}])[0].documents;
  assert.deepEqual(shapes.map(s => sheet.items.find(i => i.text === s).io), ["input", "output", "bidirectional", "bidirectional", undefined]);
}

// ------------------------------------------------------------------ 6. footprint filters from untrusted files
{
  const LI = globalThis.WaffleLibraryImportKiCad;
  const fits = (filter, name) => !!LI.matcher([name], {name: n => n, library: () => "", pads: () => ["1"], geometry: n => n})({fpFilters: [filter], pins: ["1"]}).chosen;
  for (const [pattern, name, want] of [
    ["SOIC*8*", "soic-8_3.9x4.9mm", true], ["R_0?05*", "R_0605_1612", true], ["R_0?05*", "R_0603_1608", false],
    ["a.*b[0]+$", "A.*B[0]+$", true], ["a.*b", "axxb", false], ["***", "anything", true], ["Package_SO:SOIC*8*", "Package_SO:SOIC-8", true]
  ]) assert.equal(fits(pattern, name), want, pattern + " on " + name);

  // An empty filter, or none, chooses no footprint.
  for (const filters of ["", "   ", null]) {
    const symbol = `(kicad_symbol_lib (version 20231120) (generator test) (symbol "Bare" (property "Reference" "U" (at 0 0 0)) ${filters == null ? "" : `(property "ki_fp_filters" "${filters}" (at 0 0 0))`} (symbol "Bare_1_1" (pin passive line (at 0 0 0) (length 1) (name "A") (number "1")))))`;
    const def = LI.pair([{name: "bare.kicad_sym", text: symbol}, {name: "One.kicad_mod", text: '(footprint "One" (layer "F.Cu") (pad "1" smd rect (at 0 0) (size 1 1) (layers "F.Cu")))'}]).library.find(d => d.name === "Bare");
    assert.ok(def && !def.footprint, "filter " + JSON.stringify(filters));
  }
  assert.equal(fits("", "x"), false);

  // A pattern that costs a backtracking matcher exponential time, then a filter over 256 characters and one past the 64th, which are not read.
  const evilPattern = "*a".repeat(25) + "*b", evilText = "a".repeat(100) + "c";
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
  const start = Date.now();
  const paired = LI.pair([
    {name: "evil.kicad_sym", text: symText},
    {name: evilText + ".kicad_mod", text: modText(evilText)},
    {name: longFilter + ".kicad_mod", text: modText(longFilter)},
    {name: "MATCH_AFTER_CAP_1.kicad_mod", text: modText("MATCH_AFTER_CAP_1")}
  ]);
  assert.ok(Date.now() - start < 10000, "the filters are matched without backtracking");
  const evilDef = paired.library.find(d => d.name === "EvilPart");
  assert.ok(evilDef && !evilDef.footprint, "no footprint is found through those filters");

  // S4-2: wildcard must not truncate pattern/text asymmetrically (256 vs 255), and WaffleImportFormats.wildcard delegates to WaffleKiCadRecords.wildcard.
  assert.equal(KR.wildcard("a".repeat(255), "a".repeat(255) + "X"), false, "255-char pattern must not match 256-char string with trailing X");
  assert.equal(KR.wildcard("a".repeat(256), "a".repeat(256)), true, "256-char exact pattern matches 256-char string");
  assert.equal(KR.wildcard("a".repeat(256), "a".repeat(256) + "X"), false, "256-char exact pattern rejects 257-char string");
  assert.equal(KR.wildcard("a".repeat(300) + "*", "a".repeat(300) + "XYZ"), true, "long wildcard matches full string");
  assert.equal(KR.wildcard("a".repeat(300) + "*", "a".repeat(299) + "XYZ"), false, "long wildcard checks full prefix");
  assert.equal(WaffleImportFormats.wildcard("a".repeat(255), "a".repeat(255) + "X"), false, "WaffleImportFormats.wildcard matches WaffleKiCadRecords.wildcard");
  assert.equal(WaffleImportFormats.wildcard("a".repeat(256), "a".repeat(256)), true, "WaffleImportFormats.wildcard handles 256-char exact match");
}

console.log("PASS KiCad codec: numbers and strings, older spellings, escaped names, layers, parametric pads and footprint filters");
