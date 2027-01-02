"use strict";
// Rust/WebAssembly KiCad S-expression parser & bulk extractor (engine/src/kicad.rs,
// engine/src/kicad_fast.rs, engine/bridge.js) vs pure JS fallback (sexpr.js, import-kicad.js,
// kicad-pcb-fast.js): bit-for-bit parity on syntax, errors, PCB/schematic/library/DRU imports,
// exactValues, sourcePourSignature, copperBasis, contours, fidelity reports, round-trip exports,
// large >1 MiB reset/retirement, and desktop/served worker WASM activation & idle-worker upgrade.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const app = path.join(__dirname, "../../app");
const {appFile, appFileFrom} = require("../support/app-source-paths.cjs");
const {withGlobals, withProps} = require("../support/kernel-test.cjs");
const noEngine = (globalThis.WAFFLE_NO_ENGINE ?? process.env.WAFFLE_NO_ENGINE) === "1";
if (!noEngine) require("../../app/engine-core.js");
const engine = globalThis.WaffleEngine;
const mode = globalThis.ATRIUM_ENGINE ?? process.env.ATRIUM_ENGINE;
if (mode === "wasm" && !noEngine) assert.ok(engine?.available, "Wasm: " + engine?.failure);

require("../../app/translator-worker-modules.js");
for (const name of WaffleTranslatorWorkerModules["import-formats"]) {
  if (name === "shared/encoding-crypto/vendor/cfb.min.js") globalThis.CFB = require(appFileFrom(app, name));
  else require(appFileFrom(app, name));
}
for (const name of ["translator-table", "translator-registry", "translator-provenance", "translator-adapters", "translators", "kicad-export"])
  require(appFile(name + ".js"));

const enc = new TextEncoder();
const fixturePath = (...parts) => path.join(__dirname, "../fixtures/import", ...parts);
const readFixture = (...parts) => ({name: parts.at(-1), bytes: new Uint8Array(fs.readFileSync(fixturePath(...parts)))});
const SEED_DIGEST = "0".repeat(64);

function withDeterministicIds(fn) {
  let seq = 0;
  return withProps(WaffleUUID, {
    next: () => "00000000-0000-7000-8000-" + String(++seq).padStart(12, "0")
  }, () => Waffle.withRevisionIds(SEED_DIGEST, fn));
}

// Preserves every field bit-for-bit (including exactValues, sourcePourSignature, copperBasis, contours)
// by running both sides under identical deterministic IDs; only converts TypedArrays for deepStrictEqual.
function comparable(v) {
  if (v === null || typeof v !== "object") return v;
  if (ArrayBuffer.isView(v)) return Array.from(v);
  if (Array.isArray(v)) return v.map(comparable);
  const out = {};
  for (const k of Object.keys(v)) out[k] = comparable(v[k]);
  return out;
}

function normalizeReport(report) {
  return {
    direction: report.direction,
    translator: report.translator,
    notes: report.notes,
    kinds: report.kinds.map(row => ({
      kind: row.kind,
      kept: row.kept,
      approximated: row.approximated,
      dropped: row.dropped,
      references: [...WaffleTranslatorRegistry.references(row)].map(({source, status, reason, count}) => ({source, status, reason, count}))
    }))
  };
}

function assertNoFallback(label, fn, {expectFallback = false, expectCall = true} = {}) {
  const fallbacksBefore = engine?.available ? engine.stats.fallbacks : 0;
  const callsBefore = engine?.available ? engine.stats.calls : 0;
  const result = fn();
  if (engine?.available) {
    if (expectCall) assert.ok(engine.stats.calls > callsBefore, "expected WASM engine call on " + label);
    else assert.equal(engine.stats.calls, callsBefore, "expected WASM engine bypass on " + label);
    if (expectFallback) assert.ok(engine.stats.fallbacks > fallbacksBefore, "expected engine fallback on " + label);
    else assert.equal(engine.stats.fallbacks, fallbacksBefore, "unexpected silent fallback on " + label);
  }
  return result;
}

function compareSexpr(bytesOrText, label, {asString = false, opts = undefined, expectFallback = false, expectCall = true} = {}) {
  const input = asString ? bytesOrText : (WaffleSexpr.isBytes(bytesOrText) ? bytesOrText : enc.encode(bytesOrText));
  const wasmVal = assertNoFallback("S-expr " + label, () => WaffleSexpr.parse(input, opts), {expectFallback, expectCall});
  const jsVal = withGlobals({WaffleEngine: undefined}, () => WaffleSexpr.parse(input, opts));
  assert.deepStrictEqual(wasmVal, jsVal, "S-expr parity: " + label);
  return wasmVal;
}

function compareSexprError(bytesOrText, label, {asString = false, opts = {pts: true, pcb: true}, expectFallback = false, expectCall = true} = {}) {
  const input = asString ? bytesOrText : (WaffleSexpr.isBytes(bytesOrText) ? bytesOrText : enc.encode(bytesOrText));
  let wasmErr = null, jsErr = null;
  assertNoFallback("S-expr error " + label, () => {
    try { WaffleSexpr.parse(input, opts); } catch (e) { wasmErr = e.message; }
  }, {expectFallback, expectCall});
  try { withGlobals({WaffleEngine: undefined}, () => WaffleSexpr.parse(input, opts)); } catch (e) { jsErr = e.message; }
  assert.ok(jsErr, "expected JS error on " + label);
  assert.equal(wasmErr, jsErr, "S-expr error parity: " + label);
}

function compareImport(files, name, opts = {}) {
  const wasm = assertNoFallback("import " + name, () =>
    withDeterministicIds(() => WaffleTranslators.import(files, {name, source_rules: "use", translator: "kicad", ...opts})));
  const js = withGlobals({WaffleEngine: undefined}, () =>
    withDeterministicIds(() => WaffleTranslators.import(files, {name, source_rules: "use", translator: "kicad", ...opts})));
  assert.deepStrictEqual(comparable(wasm.model), comparable(js.model), name + ": model mismatch");
  assert.deepStrictEqual(normalizeReport(wasm.report), normalizeReport(js.report), name + ": report mismatch");
  assert.deepStrictEqual(comparable(wasm.provenance), comparable(js.provenance), name + ": provenance mismatch");
  return wasm;
}

// 1. Direct S-expression syntax, escapes, Unicode, BOM, U+FEFF strings, lone surrogates, comments, and error parity.
compareSexpr('(root "a\\"b\\\\c" "\\a\\b\\f\\n\\r\\t\\v" "\\x41\\xff\\xag" "\\101\\377\\777\\8" "\\q\\xG" "emoji \u{1F600} café")', "escapes+unicode");
compareSexpr("# comment 1\n  # comment 2\n(kicad_pcb (net 1 #PWR01) #inline \"#quoted\")", "comments");
compareSexpr(Uint8Array.from([0xEF, 0xBB, 0xBF, ...enc.encode('(kicad_pcb (version 20240108) (a "<<<<<<<"))')]), "bom+quoted-conflict");
// Leading U+FEFF inside the string pool must not be stripped by TextDecoder (would shift all later strings by -1).
const pad16k = " ".repeat(16384);
const pcbOpts = {pts: true, pcb: true};
compareSexpr('("\uFEFF" "hello" "world")', "feff-first-string-bytes");
compareSexpr('("\uFEFF" "hello" "world"' + pad16k + ')', "feff-first-string-text", {asString: true, opts: pcbOpts});
compareSexpr('("" "\uFEFF" "hello" "world")', "feff-second-string-bytes");
compareSexpr('("" "\uFEFF" "hello" "world"' + pad16k + ')', "feff-second-string-text", {asString: true, opts: pcbOpts});
// Double-BOM Uint8Array: both WASM and JS strip at most one leading BOM, so the second U+FEFF causes the exact same error.
compareSexprError(Uint8Array.from([0xEF, 0xBB, 0xBF, 0xEF, 0xBB, 0xBF, ...enc.encode("(a)")]), "double-bom-bytes");
// Leading U+FEFF on a JS string: WASM must match JS parseText (does not strip BOM on JS strings).
compareSexprError("\uFEFF(a" + pad16k + ")", "bom-prefixed-js-string", {asString: true, opts: pcbOpts});
// Valid surrogate pair in a >=16 KB JS string executes WASM cleanly; lone UTF-16 surrogates bypass WASM to parseText.
compareSexpr('(a "\u{1F600}" "ok"' + pad16k + ')', "valid-surrogate-pair-js-string", {asString: true, opts: pcbOpts});
compareSexpr('(a "\uD800" "\uDFFF" "ok"' + pad16k + ')', "lone-surrogate-js-string", {asString: true, opts: pcbOpts, expectCall: false});
// Invalid UTF-8 bytes must cleanly fall back to JS TextDecoder semantics.
if (engine?.available) {
  compareSexpr(Uint8Array.from([40, 97, 32, 34, 0xFF, 0xFE, 34, 41]), "invalid-utf8-fallback", {expectFallback: true});
}
// Malformed nameless footprint: fp[1] is the fp_line list itself, so fast fp_line must not consume it.
{
  const namelessFp = '(kicad_pcb (version 20240108) (footprint (fp_line (start 0 0) (end 1 1) (width 0.12) (layer "F.SilkS"))))';
  const parsedNameless = compareSexpr(namelessFp, "nameless-footprint-sexpr", {opts: pcbOpts});
  assert.equal(parsedNameless._kPools, undefined, "nameless footprint fp_line must stay on general tape");
  compareImport([{name: "nameless-fp.kicad_pcb", bytes: enc.encode(namelessFp)}], "nameless-footprint");
}
// Empty (pts) must stay on general tape as ["pts"] with zero fallback (both empty-only and mixed).
{
  const emptyPtsPcb = '(kicad_pcb (version 20240108) (gr_poly (pts) (layer "F.SilkS")))';
  const parsedEmpty = compareSexpr(emptyPtsPcb, "empty-pts-only", {opts: pcbOpts});
  assert.deepStrictEqual(parsedEmpty[2][1], ["pts"], "empty (pts) preserves exact ['pts'] AST shape");
  compareImport([{name: "empty-pts.kicad_pcb", bytes: enc.encode(emptyPtsPcb)}], "empty-pts-only");
  const mixedPtsPcb = '(kicad_pcb (version 20240108) (gr_poly (pts) (layer "F.SilkS")) (gr_poly (pts (xy 0 0) (xy 5 0) (xy 5 5)) (layer "F.SilkS")))';
  const parsedMixed = assertNoFallback("mixed-pts-parse", () => WaffleSexpr.parse(enc.encode(mixedPtsPcb), pcbOpts));
  assert.deepStrictEqual(parsedMixed[2][1], ["pts"], "empty (pts) in mixed PCB preserves ['pts']");
  if (engine?.available) assert.ok(parsedMixed[3][1][1] instanceof Float64Array, "non-empty (pts) in mixed PCB still uses Float64Array");
  compareImport([{name: "mixed-pts.kicad_pcb", bytes: enc.encode(mixedPtsPcb)}], "mixed-pts");
}
// Plain (width ...) takes precedence over (stroke (width ...)) inside fast fp_line, matching KR.strokeWidth.
{
  const bothWidthPcb = '(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal) (37 "F.SilkS" user)) (footprint "Lib:BothW" (layer "F.Cu") (at 0 0) (fp_line (start 0 0) (end 1 1) (width 0.12) (stroke (width 0.25) (type solid)) (layer "F.SilkS"))))';
  const imp = compareImport([{name: "both-width.kicad_pcb", bytes: enc.encode(bothWidthPcb)}], "fp-line-both-width");
  assert.equal(imp.model.library[0].footprint.shapes[0].width, 0.12, "plain (width 0.12) takes precedence over (stroke (width 0.25))");
}
// Exact error message & UTF-16 offset parity (including rewinds inside fast segment & via records).
for (const [label, sample] of [
  ["empty", ""],
  ["bare-atom", "hello"],
  ["two-roots", "(a) (b)"],
  ["unclosed-list", "(kicad_pcb (version 1)"],
  ["unclosed-string", '(kicad_pcb "abc)'],
  ["trailing-backslash", '(kicad_pcb "abc\\'],
  ["conflict-lt", "(kicad_pcb <<<<<<< HEAD)"],
  ["conflict-gt", "(kicad_pcb >>>>>>> main)"],
  ["conflict-inside-fp-line", '(kicad_pcb (footprint "R" (fp_line (start 0 0) (end 1 1) (layer "F.SilkS") <<<<<<<)))'],
  ["conflict-inside-segment", '(kicad_pcb (segment (start 0 0) (end 1 1) (width 0.2) (layer "F.Cu") <<<<<<<))'],
  ["unclosed-str-inside-segment", '(kicad_pcb (segment (start 0 0) (end 1 1) (width 0.2) (layer "F.Cu)))'],
  ["unbalanced-inside-segment", '(kicad_pcb (segment (start 0 0) (end 1 1) (width 0.2) (layer "F.Cu"))))'],
  ["conflict-inside-via", '(kicad_pcb (via (at 1 2) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") >>>>>>>))'],
  ["unclosed-str-inside-via", '(kicad_pcb (via (at 1 2) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu)))'],
  ["unbalanced-inside-via", '(kicad_pcb (via (at 1 2) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu"))))'],
  ["unbalanced-ascii", "(kicad_pcb))"],
  ["unbalanced-emoji", '(a "\u{1F600}"))'],
  ["unbalanced-bom", Uint8Array.from([0xEF, 0xBB, 0xBF, ...enc.encode("())")])],
  ["too-deep", "(".repeat(257) + ")".repeat(257)],
  ["too-deep-pts", "(".repeat(256) + "pts (xy 1 2)" + ")".repeat(256)],
]) compareSexprError(sample, label);
compareSexpr("(".repeat(256) + ")".repeat(256), "max-depth-256-ok");

// 2. Fixture projects & review edge-case boards (bit-for-bit parity including sourcePourSignature, copperBasis, contours, exactValues).
const demoFiles = ["demo.kicad_pro", "demo.kicad_pcb", "root.kicad_sch", "child.kicad_sch"].map(n => readFixture(n));
const demoImported = compareImport(demoFiles, "demo");
compareImport([readFixture("legacy6.kicad_sch")], "legacy6");
for (const reviewFile of [
  "kicad-future-version.kicad_pcb",
  "kicad-segment-no-start.kicad_pcb",
  "kicad-width-huge.kicad_pcb",
  "kicad-width-negative.kicad_pcb",
  "kicad9-orient.kicad_pcb",
]) {
  compareImport([readFixture("review", reviewFile)], reviewFile);
}

// 3. Comprehensive synthetic PCB covering all 4 fast paths, deferred fp_line dedup & bucket
//    collisions (layer, circle, text, extra keys), deferred remove_unused_layers footprints,
//    every TECH_FROM_KICAD + User.1..9 layer, Edge.Cuts/unknown layer general-tape fallback,
//    consecutive escaped-net segments & vias, (stroke ... (color ...)), scientific notation,
//    zones, DRU, and libraries.
const ALL_FP_LAYERS = [
  ...Object.keys(WaffleKiCadRecords.TECH_FROM_KICAD),
  "User.1", "User.2", "User.3", "User.4", "User.5", "User.6", "User.7", "User.8", "User.9",
];
const allLayerFpLines = ALL_FP_LAYERS.map((layer, idx) =>
  `    (fp_line (start ${idx} 0) (end ${idx + 0.5} 0.5) (stroke (width 0.12) (type solid) (color 0 0 0 0)) (layer "${layer}"))`
).join("\n");

const syntheticPcb = `(kicad_pcb (version 20241229) (generator "pcbnew")
  (general (thickness 1.6))
  (layers
    (0 "F.Cu" signal)
    (1 "In1.Cu" signal)
    (2 "In2.Cu" power)
    (31 "B.Cu" signal)
    (37 "F.SilkS" user)
    (36 "B.SilkS" user)
    (44 "Edge.Cuts" user)
    (48 "F.Fab" user)
    (49 "B.Fab" user)
    (39 "F.CrtYd" user)
  )
  (setup (pad_to_mask_clearance 0.05) (tenting (front yes) (back no)))
  (net 0 "")
  (net 1 "GND")
  (net 2 "/A{slash}B")
  (net 3 "unconnected-(R1-Pad2)")
  (net 4 "unconnected-(R2-Pad2)")
  (net 5 "/A/B")

  # Duplicate footprints with identical fast fp_line runs + interleaved slow shapes
  (footprint "Lib:R_0603" (layer "F.Cu") (at 10 10 0) (uuid "11111111-1111-4000-8000-000000000001")
    (property "Reference" "R1" (at 0 -1.5 0) (layer "F.SilkS"))
    (property "Value" "10k" (at 0 1.5 0) (layer "F.Fab"))
    (fp_line (start -1 -0.5) (end 1 -0.5) (stroke (width 0.12) (type solid) (color 0 0 0 0)) (layer "F.SilkS") (uuid "aaaaaaaa-0000-4000-8000-000000000001"))
    (fp_line (start 1 -0.5) (end 1 0.5) (stroke (width 0.12) (type default)) (layer "F.Silkscreen") (uuid "aaaaaaaa-0000-4000-8000-000000000002"))
    (fp_line (start 1 0.5) (end -1 0.5) (width 1e-1) (layer "F.Fab"))
    (fp_line (start -1 0.5) (end -1 -0.5) (stroke (width 0.1) (type dash)) (layer "F.SilkS"))
    (fp_line (start -0.5 0) (end 0.5 0) (width 0.1) (layer "F.CrtYd") locked)
    (fp_rect (start -0.8 -0.4) (end 0.8 0.4) (stroke (width 0.05) (type solid)) (layer "F.Fab"))
    (pad "1" smd roundrect (at -0.75 0) (size 0.8 0.9) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (net 1 "GND"))
    (pad "2" smd roundrect (at 0.75 0) (size 0.8 0.9) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (net 3 "unconnected-(R1-Pad2)"))
  )
  (footprint "Lib:R_0603" (layer "F.Cu") (at 20 10 90) (uuid "11111111-1111-4000-8000-000000000002")
    (property "Reference" "R2" (at 0 -1.5 90) (layer "F.SilkS"))
    (property "Value" "10k" (at 0 1.5 90) (layer "F.Fab"))
    (fp_line (start -1 -0.5) (end 1 -0.5) (stroke (width 0.12) (type solid) (color 0 0 0 0)) (layer "F.SilkS") (uuid "bbbbbbbb-0000-4000-8000-000000000001"))
    (fp_line (start 1 -0.5) (end 1 0.5) (stroke (width 0.12) (type solid)) (layer "F.SilkS") (uuid "bbbbbbbb-0000-4000-8000-000000000002"))
    (fp_line (start 1 0.5) (end -1 0.5) (width 0.1) (layer "F.Fab"))
    (fp_line (start -1 0.5) (end -1 -0.5) (stroke (width 0.1) (type dash)) (layer "F.SilkS"))
    (fp_line (start -0.5 0) (end 0.5 0) (width 0.1) (layer "F.CrtYd") locked)
    (fp_rect (start -0.8 -0.4) (end 0.8 0.4) (stroke (width 0.05) (type solid)) (layer "F.Fab"))
    (pad "1" smd roundrect (at -0.75 0 90) (size 0.8 0.9) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (net 2 "/A{slash}B"))
    (pad "2" smd roundrect (at 0.75 0 90) (size 0.8 0.9) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (net 4 "unconnected-(R2-Pad2)"))
  )
  # Same fpName & identical fp_line geometry/widths/points but DIFFERENT layer (F.SilkS vs F.Fab) -> distinct def!
  (footprint "Lib:SameGeom" (layer "F.Cu") (at 25 25 0) (uuid "11111111-1111-4000-8000-000000000010")
    (property "Reference" "D1" (at 0 -1.5 0) (layer "F.SilkS"))
    (property "Value" "A" (at 0 1.5 0) (layer "F.Fab"))
    (fp_line (start -1 -0.5) (end 1 -0.5) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))
    (pad "1" smd rect (at 0 0) (size 0.8 0.8) (layers "F.Cu" "F.Paste" "F.Mask") (net 1 "GND"))
  )
  (footprint "Lib:SameGeom" (layer "F.Cu") (at 35 25 0) (uuid "11111111-1111-4000-8000-000000000011")
    (property "Reference" "D2" (at 0 -1.5 0) (layer "F.SilkS"))
    (property "Value" "B" (at 0 1.5 0) (layer "F.Fab"))
    (fp_line (start -1 -0.5) (end 1 -0.5) (stroke (width 0.12) (type solid)) (layer "F.Fab"))
    (pad "1" smd rect (at 0 0) (size 0.8 0.8) (layers "F.Cu" "F.Paste" "F.Mask") (net 1 "GND"))
  )
  # Footprint dedup: different circles, different user texts, and extra shape property (strokeOutline / maskExpansion).
  (footprint "Lib:DedupEdge" (layer "F.Cu") (at 8 25 0) (uuid "11111111-1111-4000-8000-000000000020")
    (property "Reference" "C1" (at 0 -1.5 0) (layer "F.SilkS"))
    (property "Value" "1u" (at 0 1.5 0) (layer "F.Fab"))
    (fp_circle (center 0 0) (end 0.5 0) (stroke (width 0.12) (type solid)) (fill none) (layer "F.SilkS"))
    (fp_text user "PIN1" (at 0 1 0) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
    (fp_rect (start -0.5 -0.5) (end 0.5 0.5) (stroke (width 0.1) (type solid)) (fill solid) (layer "F.Fab"))
    (pad "1" smd rect (at 0 0) (size 0.5 0.5) (layers "F.Cu" "F.Mask") (net 1 "GND"))
  )
  (footprint "Lib:DedupEdge" (layer "F.Cu") (at 12 25 0) (uuid "11111111-1111-4000-8000-000000000021")
    (property "Reference" "C2" (at 0 -1.5 0) (layer "F.SilkS"))
    (property "Value" "1u" (at 0 1.5 0) (layer "F.Fab"))
    (fp_circle (center 0 0) (end 0.8 0) (stroke (width 0.12) (type solid)) (fill solid) (layer "F.SilkS"))
    (fp_text user "PIN2" (at 0 1 90) (layer "F.SilkS") (effects (font (size 1 1) (thickness 0.15))))
    (fp_rect (start -0.5 -0.5) (end 0.5 0.5) (stroke (width 0) (type solid)) (fill solid) (layer "F.Fab"))
    (pad "1" smd rect (at 0 0) (size 0.5 0.5) (layers "F.Cu" "F.Mask") (net 1 "GND"))
  )
  # Deferred remove_unused_layers footprint with fast fp_line records (must materialize before pendingFootprints).
  (footprint "Lib:THT_Unused" (layer "F.Cu") (at 40 20 0) (uuid "11111111-1111-4000-8000-000000000012")
    (property "Reference" "J1" (at 0 -2 0) (layer "F.SilkS"))
    (property "Value" "HDR" (at 0 2 0) (layer "F.Fab"))
    (fp_line (start -2 -1) (end 2 -1) (stroke (width 0.15) (type solid)) (layer "F.SilkS"))
    (fp_line (start 2 -1) (end 2 1) (stroke (width 0.15) (type solid)) (layer "F.Fab"))
    (pad "1" thru_hole circle (at 0 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu" "*.Mask") (remove_unused_layers yes) (net 1 "GND"))
  )
  # All TECH_FROM_KICAD + User.1..9 layers inside fast fp_line runs, plus Edge.Cuts & unknown layer staying on general tape.
  (footprint "Lib:AllLayers" (layer "F.Cu") (at 5 30 0) (uuid "11111111-1111-4000-8000-000000000013")
    (property "Reference" "M1" (at 0 -2 0) (layer "F.SilkS"))
    (property "Value" "LAYERS" (at 0 2 0) (layer "F.Fab"))
${allLayerFpLines}
    (fp_line (start 0 2) (end 1 2) (stroke (width 0.12) (type solid)) (layer "Edge.Cuts"))
    (fp_line (start 0 3) (end 1 3) (stroke (width 0.12) (type solid)) (layer "Unknown.Layer"))
    (pad "1" smd rect (at 0 0) (size 0.5 0.5) (layers "F.Cu" "F.Mask") (net 1 "GND"))
  )
  (footprint "Lib:R_0603" (layer "B.Cu") (at 30 10 180) (uuid "11111111-1111-4000-8000-000000000003")
    (property "Reference" "R3" (at 0 -1.5 180) (layer "B.SilkS"))
    (property "Value" "10k" (at 0 1.5 180) (layer "B.Fab"))
    (fp_line (start -1 -0.5) (end 1 -0.5) (stroke (width 0.12) (type solid)) (layer "B.SilkS"))
    (fp_line (start 1 -0.5) (end 1 0.5) (stroke (width 0.12) (type solid)) (layer "B.Fab"))
    (pad "1" smd rect (at -0.75 0) (size 0.8 0.9) (layers "B.Cu" "B.Paste" "B.Mask") (net 1 "GND"))
  )

  # Board outline
  (gr_rect (start 0 0) (end 50 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))

  # Fast segments including consecutive escaped-net colliding segments ("/A{slash}B" vs "/A/B")
  # interleaved with slow segments (mask opening, non-copper layer)
  (segment (start 10 10) (end 20 10) (width 0.25) (layer "F.Cu") (net 1) (uuid "22222222-2222-4000-8000-000000000001"))
  (segment (start 20 10) (end 25 10) (width 0.2) (layer "In1.Cu") (net 3) (locked yes) (uuid "22222222-2222-4000-8000-ABCDEF000002"))
  (segment (start 12 12) (end 18 12) (width 0.15) (layer "F.Cu") (net 2 "/A{slash}B") (tstamp deadbeef))
  (segment (start 18 12) (end 22 12) (width 0.15) (layer "F.Cu") (net 2 "/A{slash}B") (tstamp deadbee0))
  (segment (start 12 13) (end 18 13) (width 0.15) (layer "F.Cu") (net 5 "/A/B"))
  (segment (start 5 5) (end 8 5) (width 0.2) (layers "F.Cu" "F.Mask") (net 1))
  (segment (start 5 6) (end 8 6) (width 0.2) (layer "F.SilkS") (net 1))

  # Fast vias (through, blind, micro, locked, consecutive escaped-net colliding vias) interleaved with slow via
  (via (at 15 15) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1) (uuid "33333333-3333-4000-8000-000000000001"))
  (via (at 15.5 15) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 2 "/A{slash}B"))
  (via (at 15.8 15) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 2 "/A{slash}B"))
  (via blind (at 16 15) (size 0.5) (drill 0.2) (layers "F.Cu" "In1.Cu") (net 1) locked)
  (via micro (at 17 15) (size 0.35) (drill 0.15) (layers "F.Cu" "In1.Cu") (net 1))
  (via (at 18 15) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1) (tenting (front no) (back yes)) (free))

  # Zones: fast pts + filled_polygon, plus curved arc pts fallback + keepout
  (zone (net 1) (net_name "GND") (layer "F.Cu") (uuid "44444444-4444-4000-8000-000000000001")
    (connect_pads (clearance 0.2)) (min_thickness 0.2)
    (fill yes (thermal_gap 0.3) (thermal_bridge_width 0.3))
    (polygon (pts (xy 2 2) (xy 48 2) (xy 48 38) (xy 2 38)))
    (filled_polygon (layer "F.Cu") (pts (xy 3 3) (xy 47 3) (xy 47 37) (xy 3 37)))
  )
  (zone (net 0) (net_name "") (layers "F.Cu" "B.Cu")
    (keepout (tracks not_allowed) (vias allowed) (pads allowed) (copperpour not_allowed) (footprints allowed))
    (polygon (pts (xy 20 20) (arc (start 22 20) (mid 24 22) (end 26 20)) (xy 26 26) (xy 20 26)))
  )
)`;
const syntheticDru = `(version 1)
(rule "High-voltage clearance"
  (condition "A.NetName == 'GND'")
  (constraint clearance (min 0.35mm)))`;
const synthImported = compareImport([
  {name: "synth.kicad_pcb", bytes: enc.encode(syntheticPcb)},
  {name: "synth.kicad_dru", bytes: enc.encode(syntheticDru)},
], "synth");

// Verify footprint deduplication & escaped-net note deduplication.
const synthBoard = synthImported.model.documents.find(d => d.kind === "pcb");
const partOf = ref => synthBoard.items.find(i => i.kind === "part" && i.ref === ref);
assert.equal(partOf("R1").def, partOf("R2").def, "identical footprints share one definition even with F.SilkS vs F.Silkscreen");
assert.notEqual(partOf("R1").def, partOf("R3").def, "bottom-side footprint with different shapes gets its own definition");
assert.notEqual(partOf("D1").def, partOf("D2").def, "same fp_line geometry on different layers must get distinct definitions");
assert.notEqual(partOf("C1").def, partOf("C2").def, "footprints differing in circle/text/strokeOutline must get distinct definitions");
const j1Def = synthImported.model.library.find(d => d.id === partOf("J1").def);
assert.equal(j1Def.footprint.shapes.length, 2, "deferred remove_unused_layers footprint keeps all fast fp_lines");
const m1Def = synthImported.model.library.find(d => d.id === partOf("M1").def);
assert.equal(m1Def.footprint.shapes.length, ALL_FP_LAYERS.length, "all TECH_FROM_KICAD + User.1..9 fast fp_lines materialized");
assert.equal(synthBoard.notes.filter(n => /as KiCad stores it/.test(n)).length, 1, "escaped-net collision note emitted exactly once");

// 4. Verify all 4 WASM fast-path pools, exact TECH_FROM_KICAD + User.1..9 fast fp_line count,
//    and Edge.Cuts/unknown layer general-tape fallback on syntheticPcb.
if (engine?.available) {
  const parsed = assertNoFallback("fast-pools", () => WaffleSexpr.parse(enc.encode(syntheticPcb), {pts: true, pcb: true}));
  const pools = parsed._kPools;
  assert.ok(pools && pools.layout && pools.layout.segNetA === 2 && pools.layout.viaNetA === 3, "WASM parse attaches _kPools with named column layout");
  assert.ok(pools.fpLinesU32.length > 0, "fp_line fast pool populated");
  assert.ok(pools.segsU32.length > 0, "segment fast pool populated");
  assert.ok(pools.viasU32.length > 0, "via fast pool populated");
  const m1Node = parsed.find(k => Array.isArray(k) && k[0] === "footprint" && k[1] === "Lib:AllLayers");
  const m1Runs = m1Node.filter(k => k?._kRun === "fp_line");
  assert.equal(m1Runs.reduce((n, r) => n + r.count, 0), ALL_FP_LAYERS.length, "every TECH_FROM_KICAD + User.1..9 layer entered fast fp_line pool");
  const m1GeneralFpLines = m1Node.filter(k => Array.isArray(k) && k[0] === "fp_line");
  assert.equal(m1GeneralFpLines.length, 2, "Edge.Cuts and Unknown.Layer fp_lines stayed on general tape");
  const runs = new Set();
  let hasFlatPts = false;
  const walkFast = node => {
    if (!node || typeof node !== "object") return;
    if (node._kRun) { runs.add(node._kRun); return; }
    if (Array.isArray(node)) {
      if (node[0] === "pts" && node[1] instanceof Float64Array && node[1].length >= 8) hasFlatPts = true;
      for (let i = 0; i < node.length; i++) walkFast(node[i]);
    }
  };
  walkFast(parsed);
  assert.ok(hasFlatPts, "pts fast Float64Array path fired");
  for (const kind of ["fp_line", "segment", "via"]) assert.ok(runs.has(kind), "_kRun marker emitted for " + kind);
}

// 5. > 1 MiB synthetic PCB covering engine_reset(), large run coalescing, and WASM memory cleanup.
{
  const segs = Array.from({length: 14000}, (_, i) =>
    `(segment (start ${(i % 200) * 0.5} ${(i / 200 | 0) * 0.5}) (end ${(i % 200) * 0.5 + 0.4} ${(i / 200 | 0) * 0.5}) (width 0.2) (layer "F.Cu") (net 1))`
  ).join("\n");
  const largePcb = `(kicad_pcb (version 20240108) (layers (0 "F.Cu" signal) (31 "B.Cu" signal)) (net 0 "") (net 1 "GND")\n${segs}\n)`;
  const largeBytes = enc.encode(largePcb);
  assert.ok(largeBytes.byteLength > 1024 * 1024, "large synthetic PCB exceeds 1 MiB");
  const parsedLarge = assertNoFallback("large-pcb-parse", () => WaffleSexpr.parse(largeBytes, {pts: true, pcb: true}));
  if (engine?.available) {
    const segRuns = parsedLarge.filter(k => k?._kRun === "segment");
    assert.equal(segRuns.length, 1, "14,000 contiguous segments coalesce into a single _kRun");
    assert.equal(segRuns[0].count, 14000);
  }
  const boardLargeWasm = assertNoFallback("large-pcb-readBoard", () => withDeterministicIds(() => WaffleKiCadImport.readBoard("large.kicad_pcb", largeBytes)));
  const boardLargeJs = withGlobals({WaffleEngine: undefined}, () => withDeterministicIds(() => WaffleKiCadImport.readBoard("large.kicad_pcb", largeBytes)));
  assert.equal(boardLargeWasm.documents[0].items.length, 14000);
  assert.deepStrictEqual(comparable(boardLargeWasm), comparable(boardLargeJs), "large >1 MiB PCB parity");
}

// 6. Direct WaffleKiCadImport.readBoard / readSheet with Uint8Array inputs & cross-realm Uint8Array.
{
  const pcbBytes = enc.encode(syntheticPcb);
  const schBytes = readFixture("root.kicad_sch").bytes;
  const boardWasm = assertNoFallback("readBoard(Uint8Array)", () => withDeterministicIds(() => WaffleKiCadImport.readBoard("direct.kicad_pcb", pcbBytes)));
  const boardJs = withGlobals({WaffleEngine: undefined}, () => withDeterministicIds(() => WaffleKiCadImport.readBoard("direct.kicad_pcb", pcbBytes)));
  assert.deepStrictEqual(comparable(boardWasm), comparable(boardJs), "direct readBoard(Uint8Array) parity");
  const sheetWasm = assertNoFallback("readSheet(Uint8Array)", () => withDeterministicIds(() => WaffleKiCadImport.readSheet("root.kicad_sch", schBytes)));
  const sheetJs = withGlobals({WaffleEngine: undefined}, () => withDeterministicIds(() => WaffleKiCadImport.readSheet("root.kicad_sch", schBytes)));
  assert.deepStrictEqual(comparable(sheetWasm), comparable(sheetJs), "direct readSheet(Uint8Array) parity");

  if (typeof process !== "undefined" && process.versions?.node) {
    const vm = require("node:vm");
    const foreignPcb = vm.runInNewContext("new Uint8Array(arr)", {arr: Array.from(pcbBytes)});
    const foreignSch = vm.runInNewContext("new Uint8Array(arr)", {arr: Array.from(schBytes)});
    assert.equal(foreignPcb instanceof Uint8Array, false, "test requires cross-realm Uint8Array");
    compareSexpr(foreignPcb, "cross-realm-sexpr");
    const xrBoard = assertNoFallback("readBoard(cross-realm)", () => withDeterministicIds(() => WaffleKiCadImport.readBoard("direct.kicad_pcb", foreignPcb)));
    assert.deepStrictEqual(comparable(xrBoard), comparable(boardJs), "cross-realm readBoard parity");
    const xrSheet = assertNoFallback("readSheet(cross-realm)", () => withDeterministicIds(() => WaffleKiCadImport.readSheet("root.kicad_sch", foreignSch)));
    assert.deepStrictEqual(comparable(xrSheet), comparable(sheetJs), "cross-realm readSheet parity");
  }
}

// 7. Library (.kicad_sym + .kicad_mod) parity.
const libFiles = [
  {name: "TestLib.kicad_sym", bytes: enc.encode(`(kicad_symbol_lib (version 20231120) (generator "kicad_symbol_editor")
    (symbol "R_Small"
      (property "Reference" "R" (at 0 0 0) (effects (font (size 1.27 1.27))))
      (property "Value" "R_Small" (at 0 -2 0) (effects (font (size 1.27 1.27))))
      (property "Footprint" "TestFP:R_0603" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))
      (symbol "R_Small_0_1" (polyline (pts (xy -1 -2) (xy 1 -2) (xy 1 2) (xy -1 2) (xy -1 -2))))
      (symbol "R_Small_1_1"
        (pin passive line (at 0 3.81 270) (length 1.81) (name "~") (number "1"))
        (pin passive line (at 0 -3.81 90) (length 1.81) (name "~") (number "2")))))`)},
  {name: "R_0603.kicad_mod", path: "TestFP.pretty/R_0603.kicad_mod", bytes: enc.encode(`(footprint "R_0603" (version 20240108) (layer "F.Cu")
    (fp_line (start -1 -0.5) (end 1 -0.5) (stroke (width 0.12) (type solid)) (layer "F.SilkS"))
    (pad "1" smd roundrect (at -0.75 0) (size 0.8 0.9) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25))
    (pad "2" smd roundrect (at 0.75 0) (size 0.8 0.9) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25)))`)},
];
// Small decoded library strings bypass TextEncoder/WASM overhead; raw Uint8Array library files still parse in WASM.
compareSexpr(libFiles[0].bytes, "kicad-sym-raw");
compareSexpr(libFiles[1].bytes, "kicad-mod-raw");
const libWasm = assertNoFallback("kicad-library", () => withDeterministicIds(() => WaffleImportFormats.readSet(libFiles)), {expectCall: false});
const libJs = withGlobals({WaffleEngine: undefined}, () => withDeterministicIds(() => WaffleImportFormats.readSet(libFiles)));
assert.deepStrictEqual(comparable(libWasm), comparable(libJs), "KiCad library parity");

// 8. Round-trip export -> re-import parity (WASM vs JS) & MVP vs SIMD128 bit-exact tape parity.
const legacyDemo = Waffle.validate(WaffleTranslatorProvenance.toLegacy(demoImported.model, demoImported.provenance));
const demoPcb = legacyDemo.documents.find(d => d.kind === "pcb");
const exportedPcb = WaffleKiCad.exportBoard(legacyDemo, demoPcb.id);
compareImport([{name: "roundtrip.kicad_pcb", bytes: enc.encode(exportedPcb.content)}], "roundtrip");

if (engine?.available) {
  const mvp = engine.create("mvp"), simd = engine.create("simd128");
  const bytes = enc.encode(syntheticPcb);
  const tMvp = mvp.kicadParse(bytes, 3);
  assert.ok(tMvp && tMvp._kPools);
  if (simd.available) {
    const tSimd = simd.kicadParse(bytes, 3);
    assert.deepStrictEqual(tSimd, tMvp, "MVP vs SIMD128 tape parity");
    assert.deepStrictEqual(tSimd._kPools, tMvp._kPools, "MVP vs SIMD128 pools parity");
  }
}

// 9. Static & embedded import-worker.js WASM activation + desktop detect->import idle-worker upgrade via real WaffleJobHost.
require("../support/async-suite.cjs")(async () => {
  if (engine?.available && typeof process !== "undefined" && process.versions?.node) {
    const vm = require("node:vm");
    const workerPath = appFile("import-worker.js");
    const workerSrc = fs.readFileSync(workerPath, "utf8");
    const workerBundleSrc = fs.readFileSync(appFile("worker-source.js"), "utf8");
    const createWorkerCtx = (embedded, sourceText = "") => {
      const out = [];
      const ctx = vm.createContext({
        TextDecoder, TextEncoder, atob, btoa, WebAssembly,
        crypto: require("node:crypto").webcrypto, structuredClone
      });
      ctx.self = ctx;
      ctx.postMessage = msg => out.push(msg);
      ctx.importScripts = (...files) => {
        for (const f of files) {
          const file = path.resolve(path.dirname(workerPath), f);
          vm.runInContext(fs.readFileSync(file, "utf8"), ctx, {filename: file});
        }
      };
      if (embedded) {
        vm.runInContext(sourceText, ctx, {filename: "import-worker-embedded.js"});
      } else {
        vm.runInContext(workerSrc, ctx, {filename: "import-worker.js"});
      }
      return {ctx, out};
    };
    const embeddedBundle = (() => {
      const b = vm.createContext({});
      vm.runInContext(workerBundleSrc, b);
      return b.WaffleImportWorkerSource;
    })();
    for (const embedded of [false, true]) {
      const {ctx, out} = createWorkerCtx(embedded, embedded ? engine.workerSource() + "\n" + embeddedBundle : "");
      const pcbBuf = vm.runInContext("Uint8Array.from(bytes).buffer", Object.assign(ctx, {bytes: enc.encode(syntheticPcb)}));
      ctx.onmessage({data: {type: "solve", id: 1, work: "translate", job: {
        operation: "translate-import", variant: engine.variant,
        files: [{name: "worker.kicad_pcb", buffer: pcbBuf}],
        options: {translator: "kicad"}
      }}});
      const last = out.at(-1);
      assert.equal(last.type, "result", (embedded ? "embedded" : "static") + " worker import failed: " + last.message);
      assert.equal(ctx.WaffleEngine?.available, true, (embedded ? "embedded" : "static") + " worker activated WaffleEngine");
      assert.ok(ctx.WaffleEngine.stats.calls > 0, (embedded ? "embedded" : "static") + " worker invoked WASM kicadParse");
      assert.equal(ctx.WaffleEngine.stats.fallbacks, 0, (embedded ? "embedded" : "static") + " worker ran WASM without fallback");
    }

    // Desktop file:// flow through real WaffleJobHost: detect starts an idle embedded worker WITHOUT WASM,
    // then import loads WaffleEngine, invalidates the idle worker via stamp mismatch, and upgrades to WASM!
    const spawned = [];
    const page = vm.createContext({
      TextDecoder, TextEncoder, Uint8Array, ArrayBuffer, setTimeout, clearTimeout,
      performance: globalThis.performance,
      location: {href: "file:///app/index.html"},
      Waffle, WaffleNavHost: {afterWorkspaceGesture: fn => fn()},
      WaffleDiagnostics: {performance: null},
      WaffleSchAppearance, WaffleTranslatorRegistry, WaffleRevisionRecord,
      WaffleImportWorkerSource: embeddedBundle
    });
    let lazyEngineCalls = 0;
    page.WaffleLazy = {
      need: async () => {},
      engine: () => { lazyEngineCalls++; return async () => { page.WaffleEngine = engine; }; }
    };
    page.WaffleWorkerPool = {
      blobWorker(src) {
        const entry = {src, terminated: false, ctx: null};
        const {ctx} = createWorkerCtx(true, src);
        entry.ctx = ctx;
        const w = {
          onmessage: null, onerror: null, onmessageerror: null,
          postMessage(msg) {
            const cloned = structuredClone(msg);
            if (cloned.job?.buffer) cloned.job.buffer = vm.runInContext("Uint8Array.from(b).buffer", Object.assign(ctx, {b: new Uint8Array(cloned.job.buffer)}));
            if (cloned.job?.files) for (const f of cloned.job.files) f.buffer = vm.runInContext("Uint8Array.from(b).buffer", Object.assign(ctx, {b: new Uint8Array(f.buffer)}));
            Promise.resolve().then(() => ctx.onmessage({data: cloned}));
          },
          terminate() { entry.terminated = true; }
        };
        ctx.postMessage = data => { if (!entry.terminated) Promise.resolve().then(() => w.onmessage?.({data: structuredClone(data)})); };
        spawned.push(entry);
        // Re-emit ready asynchronously so WaffleJobHost.adopt() attaches onmessage first.
        Promise.resolve().then(() => { if (!entry.terminated) w.onmessage?.({data: {type: "ready"}}); });
        return w;
      },
      script() { throw Error("file:// desktop test must use embedded blobWorker"); }
    };
    for (const file of ["kernel-host.js", "layers.js", "trace.js", "faults.js", "holdings.js", "holdings-host.js", "jobs.js", "job-host.js", "import-worker-client.js", "translator-jobs.js"])
      vm.runInContext(fs.readFileSync(appFile(file), "utf8"), page, {filename: file});

    // 1. detect: must NOT load WaffleEngine; starts embedded worker with exact WaffleImportWorkerSource (no leading \n).
    const detected = await page.WaffleImport.detect("board.kicad_pcb", enc.encode("(kicad_pcb (version 20240108))"));
    assert.equal(detected.id, "kicad");
    assert.equal(lazyEngineCalls, 0, "detect does not eagerly load WaffleEngine");
    assert.equal(spawned.length, 1);
    assert.equal(spawned[0].src, embeddedBundle, "embedded worker without engine has exact source without leading newline");
    assert.equal(spawned[0].ctx.WaffleEngine, undefined, "detect worker has no WaffleEngine");

    // 2. export: must NOT load WaffleEngine either.
    const exported = await page.WaffleImport.export("kicad", Waffle.project("E", []), {});
    assert.equal(lazyEngineCalls, 0, "export does not eagerly load WaffleEngine");
    assert.equal(spawned.length, 1, "export reuses idle worker when stamp is unchanged");
    assert.ok(exported.files.length > 0);

    // 3. import: loads WaffleEngine, stamp changes ("" -> engine.variant), retires idle worker, spawns WASM worker!
    const imported = await page.WaffleImport.import([{name: "upgrade.kicad_pcb", bytes: enc.encode(syntheticPcb)}], {translator: "kicad"});
    assert.equal(lazyEngineCalls, 1, "import loads WaffleEngine via WaffleLazy.engine()");
    assert.equal(spawned.length, 2, "idle worker without WASM was replaced by upgraded WASM worker");
    assert.equal(spawned[0].terminated, true, "old idle worker without WASM was terminated");
    assert.ok(spawned[1].src.endsWith(embeddedBundle) && spawned[1].src.length > embeddedBundle.length, "upgraded worker carries engine prelude");
    assert.equal(spawned[1].ctx.WaffleEngine?.available, true, "upgraded worker has active WaffleEngine");
    assert.ok(spawned[1].ctx.WaffleEngine.stats.calls > 0, "upgraded worker ran WASM kicadParse");
    assert.equal(spawned[1].ctx.WaffleEngine.stats.fallbacks, 0, "upgraded worker had zero fallbacks");
    assert.ok(imported.model.documents.some(d => d.kind === "pcb"));
    spawned[1].terminated = true;

    // 4. Stateful WaffleJobHost.open() session with engine: true must NOT evict its worker mid-session when WaffleEngine loads.
    page.WaffleEngine = undefined;
    page.WaffleJobs.work({id: "sess.ping", owner: "session"});
    page.WaffleJobs.kind({id: "sess.ping", owner: "session", name: "ping", record: "workers",
      worker: Object.freeze({file: "packages/translator-worker/import-worker.js", source: () => embeddedBundle, engine: true}),
      run: function* (input) { return yield {work: "sess.ping", input}; }});
    let sessWorkers = 0;
    const sessSpawns = [];
    page.WaffleWorkerPool.blobWorker = src => {
      sessWorkers++;
      const entry = {src, terminated: false};
      const w = {
        onmessage: null, onerror: null, onmessageerror: null,
        postMessage(msg) {
          Promise.resolve().then(() => {
            if (entry.terminated) return;
            if (msg.type === "init") w.onmessage?.({data: {type: "more", id: msg.id}});
            else w.onmessage?.({data: {type: "result", id: msg.id, value: {workerId: sessWorkers}}});
          });
        },
        terminate() { entry.terminated = true; }
      };
      sessSpawns.push(entry);
      Promise.resolve().then(() => { if (!entry.terminated) w.onmessage?.({data: {type: "ready"}}); });
      return w;
    };
    const session = page.WaffleJobHost.open({init: () => [{state: "loaded"}], worker: {source: () => embeddedBundle, engine: true}});
    const r1 = await session.run("sess.ping", {}).done;
    assert.equal(r1.value.workerId, 1);
    // Load WaffleEngine mid-session: stateful session must keep worker #1 without evicting its in-memory state!
    page.WaffleEngine = engine;
    const r2 = await session.run("sess.ping", {}).done;
    assert.equal(r2.value.workerId, 1, "stateful open() session keeps its worker when WaffleEngine loads mid-session");
    assert.equal(sessSpawns.length, 1, "no replacement worker spawned mid-session");
    assert.equal(sessSpawns[0].terminated, false, "stateful session worker not terminated mid-session");
    session.close();
  }
  console.log(engine?.available ? "kicad-wasm-parity: Wasm vs JS fallback parity ok (" + engine.variant + ")" : "kicad-wasm-parity: JS-only run ok");
});
