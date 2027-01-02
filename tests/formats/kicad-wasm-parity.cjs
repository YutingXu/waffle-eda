"use strict";
// Rust/WebAssembly KiCad S-expression parser & bulk extractor (engine/src/kicad.rs,
// engine/bridge.js) vs pure JS fallback (sexpr.js, import-kicad.js): exact parity on syntax,
// error messages, PCB/schematic/library/DRU imports, fidelity reports, and round-trip exports.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const app = path.join(__dirname, "../../app");
const {appFile, appFileFrom} = require("../support/app-source-paths.cjs");
const {withGlobals} = require("../support/kernel-test.cjs");
require("../../app/engine-core.js");
const engine = globalThis.WaffleEngine;
const mode = globalThis.ATRIUM_ENGINE ?? process.env.ATRIUM_ENGINE;
if (mode === "wasm") assert.ok(engine?.available, "Wasm: " + engine?.failure);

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

const UUID_V7_G = /[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}/g;
function normalize(root) {
  const map = new Map();
  let n = 0;
  const normOne = s => {
    let id = map.get(s);
    if (!id) map.set(s, id = "GEN-" + (++n));
    return id;
  };
  const normStr = s => s.includes("-") ? s.replace(UUID_V7_G, normOne) : s;
  const walk = (v, key) => {
    if (v === null || typeof v !== "object") return typeof v === "string" && key !== "kicadSourceId" ? normStr(v) : v;
    if (ArrayBuffer.isView(v)) return Array.from(v);
    if (Array.isArray(v)) return v.map(x => walk(x, ""));
    const out = {};
    for (const k of Object.keys(v)) {
      if (k === "sourcePourSignature" || k === "contours" || k === "copperBasis" || k === "exactValues") continue;
      out[normStr(k)] = walk(v[k], k);
    }
    return out;
  };
  return walk(root, "");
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

function isU8View(x) {
  return ArrayBuffer.isView(x) && Object.prototype.toString.call(x) === "[object Uint8Array]";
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
  const input = asString ? bytesOrText : (isU8View(bytesOrText) ? bytesOrText : enc.encode(bytesOrText));
  const wasmVal = assertNoFallback("S-expr " + label, () => WaffleSexpr.parse(input, opts), {expectFallback, expectCall});
  const jsVal = withGlobals({WaffleEngine: undefined}, () => WaffleSexpr.parse(input, opts));
  assert.deepStrictEqual(wasmVal, jsVal, "S-expr parity: " + label);
  return wasmVal;
}

function compareSexprError(bytesOrText, label, {asString = false, opts = {pts: true, pcb: true}, expectFallback = false, expectCall = true} = {}) {
  const input = asString ? bytesOrText : (isU8View(bytesOrText) ? bytesOrText : enc.encode(bytesOrText));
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
    WaffleTranslators.import(files, {name, source_rules: "use", translator: "kicad", ...opts}));
  const js = withGlobals({WaffleEngine: undefined}, () =>
    WaffleTranslators.import(files, {name, source_rules: "use", translator: "kicad", ...opts}));
  assert.deepStrictEqual(normalize(wasm.model), normalize(js.model), name + ": model mismatch");
  assert.deepStrictEqual(normalizeReport(wasm.report), normalizeReport(js.report), name + ": report mismatch");
  assert.deepStrictEqual(normalize(wasm.provenance), normalize(js.provenance), name + ": provenance mismatch");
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

// 2. Fixture projects & review edge-case boards.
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
//    collisions, deferred remove_unused_layers footprints, every TECH_FROM_KICAD + User.1..9 layer,
//    (stroke ... (color ...)), scientific notation, slow-path fallbacks, sibling audit indices,
//    escaped net collisions, zones, DRU, and libraries.
const ALL_FP_LAYERS = [
  "F.SilkS", "B.SilkS", "F.Silkscreen", "B.Silkscreen",
  "F.Mask", "B.Mask", "F.Paste", "B.Paste",
  "Dwgs.User", "User.Drawings", "Cmts.User", "User.Comments",
  "Eco1.User", "Eco2.User", "User.Eco1", "User.Eco2",
  "F.Fab", "B.Fab", "F.Fabrication", "B.Fabrication",
  "F.CrtYd", "B.CrtYd", "F.Courtyard", "B.Courtyard",
  "F.Adhes", "B.Adhes", "F.Adhesive", "B.Adhesive",
  "Margin", "User.Margin",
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
  # Deferred remove_unused_layers footprint with fast fp_line records (must materialize before pendingFootprints).
  (footprint "Lib:THT_Unused" (layer "F.Cu") (at 40 20 0) (uuid "11111111-1111-4000-8000-000000000012")
    (property "Reference" "J1" (at 0 -2 0) (layer "F.SilkS"))
    (property "Value" "HDR" (at 0 2 0) (layer "F.Fab"))
    (fp_line (start -2 -1) (end 2 -1) (stroke (width 0.15) (type solid)) (layer "F.SilkS"))
    (fp_line (start 2 -1) (end 2 1) (stroke (width 0.15) (type solid)) (layer "F.Fab"))
    (pad "1" thru_hole circle (at 0 0) (size 1.6 1.6) (drill 0.8) (layers "*.Cu" "*.Mask") (remove_unused_layers yes) (net 1 "GND"))
  )
  # All TECH_FROM_KICAD + User.1..9 layers inside fast fp_line runs.
  (footprint "Lib:AllLayers" (layer "F.Cu") (at 5 30 0) (uuid "11111111-1111-4000-8000-000000000013")
    (property "Reference" "M1" (at 0 -2 0) (layer "F.SilkS"))
    (property "Value" "LAYERS" (at 0 2 0) (layer "F.Fab"))
${allLayerFpLines}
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

  # Fast segments (standard, locked, uppercase UUID, tstamp, net collision "/A/B", routed unconnected net, inner layer)
  # interleaved with slow segments (mask opening, non-copper layer)
  (segment (start 10 10) (end 20 10) (width 0.25) (layer "F.Cu") (net 1) (uuid "22222222-2222-4000-8000-000000000001"))
  (segment (start 20 10) (end 25 10) (width 0.2) (layer "In1.Cu") (net 3) (locked yes) (uuid "22222222-2222-4000-8000-ABCDEF000002"))
  (segment (start 12 12) (end 18 12) (width 0.15) (layer "F.Cu") (net 99 "/A/B") (tstamp deadbeef))
  (segment (start 5 5) (end 8 5) (width 0.2) (layers "F.Cu" "F.Mask") (net 1))
  (segment (start 5 6) (end 8 6) (width 0.2) (layer "F.SilkS") (net 1))

  # Fast vias (through, blind, micro, locked) interleaved with slow vias (tenting override, free, remove_unused_layers)
  (via (at 15 15) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1) (uuid "33333333-3333-4000-8000-000000000001"))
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

// Verify the two identical R_0603 footprints shared one definition, while same-geometry different-layer D1/D2 did not.
const synthBoard = synthImported.model.documents.find(d => d.kind === "pcb");
const partOf = ref => synthBoard.items.find(i => i.kind === "part" && i.ref === ref);
assert.equal(partOf("R1").def, partOf("R2").def, "identical footprints share one definition even with F.SilkS vs F.Silkscreen");
assert.notEqual(partOf("R1").def, partOf("R3").def, "bottom-side footprint with different shapes gets its own definition");
assert.notEqual(partOf("D1").def, partOf("D2").def, "same fp_line geometry on different layers must get distinct definitions");
const j1Def = synthImported.model.library.find(d => d.id === partOf("J1").def);
assert.equal(j1Def.footprint.shapes.length, 2, "deferred remove_unused_layers footprint keeps all fast fp_lines");
const m1Def = synthImported.model.library.find(d => d.id === partOf("M1").def);
assert.equal(m1Def.footprint.shapes.length, ALL_FP_LAYERS.length, "all TECH_FROM_KICAD + User.1..9 fast fp_lines materialized");

// 4. Verify all 4 WASM fast-path pools & _kRun markers actually fire on syntheticPcb.
if (engine?.available) {
  const parsed = assertNoFallback("fast-pools", () => WaffleSexpr.parse(enc.encode(syntheticPcb), {pts: true, pcb: true}));
  const pools = parsed._kPools;
  assert.ok(pools && pools.layout, "WASM parse attaches _kPools with named layout");
  assert.ok(pools.fpLinesU32.length > 0, "fp_line fast pool populated");
  assert.ok(pools.segsU32.length > 0, "segment fast pool populated");
  assert.ok(pools.viasU32.length > 0, "via fast pool populated");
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

// 5. Direct WaffleKiCadImport.readBoard / readSheet with Uint8Array inputs & cross-realm Uint8Array.
{
  const pcbBytes = enc.encode(syntheticPcb);
  const schBytes = readFixture("root.kicad_sch").bytes;
  const boardWasm = assertNoFallback("readBoard(Uint8Array)", () => WaffleKiCadImport.readBoard("direct.kicad_pcb", pcbBytes));
  const boardJs = withGlobals({WaffleEngine: undefined}, () => WaffleKiCadImport.readBoard("direct.kicad_pcb", pcbBytes));
  assert.deepStrictEqual(normalize(boardWasm), normalize(boardJs), "direct readBoard(Uint8Array) parity");
  const sheetWasm = assertNoFallback("readSheet(Uint8Array)", () => WaffleKiCadImport.readSheet("root.kicad_sch", schBytes));
  const sheetJs = withGlobals({WaffleEngine: undefined}, () => WaffleKiCadImport.readSheet("root.kicad_sch", schBytes));
  assert.deepStrictEqual(normalize(sheetWasm), normalize(sheetJs), "direct readSheet(Uint8Array) parity");

  if (typeof process !== "undefined" && process.versions?.node) {
    const vm = require("node:vm");
    const foreignPcb = vm.runInNewContext("new Uint8Array(arr)", {arr: Array.from(pcbBytes)});
    const foreignSch = vm.runInNewContext("new Uint8Array(arr)", {arr: Array.from(schBytes)});
    assert.equal(foreignPcb instanceof Uint8Array, false, "test requires cross-realm Uint8Array");
    compareSexpr(foreignPcb, "cross-realm-sexpr");
    const xrBoard = assertNoFallback("readBoard(cross-realm)", () => WaffleKiCadImport.readBoard("direct.kicad_pcb", foreignPcb));
    assert.deepStrictEqual(normalize(xrBoard), normalize(boardJs), "cross-realm readBoard parity");
    const xrSheet = assertNoFallback("readSheet(cross-realm)", () => WaffleKiCadImport.readSheet("root.kicad_sch", foreignSch));
    assert.deepStrictEqual(normalize(xrSheet), normalize(sheetJs), "cross-realm readSheet parity");
  }
}

// 6. Library (.kicad_sym + .kicad_mod) parity.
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
const libWasm = assertNoFallback("kicad-library", () => WaffleImportFormats.readSet(libFiles), {expectCall: false});
const libJs = withGlobals({WaffleEngine: undefined}, () => WaffleImportFormats.readSet(libFiles));
assert.deepStrictEqual(normalize(libWasm), normalize(libJs), "KiCad library parity");

// 7. Round-trip export -> re-import parity (WASM vs JS).
const legacyDemo = Waffle.validate(WaffleTranslatorProvenance.toLegacy(demoImported.model, demoImported.provenance));
const demoPcb = legacyDemo.documents.find(d => d.kind === "pcb");
const exportedPcb = WaffleKiCad.exportBoard(legacyDemo, demoPcb.id);
compareImport([{name: "roundtrip.kicad_pcb", bytes: enc.encode(exportedPcb.content)}], "roundtrip");

// 8. Verify MVP and SIMD128 variants produce bit-identical trees when both are available.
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

// 9. Static & bundled import-worker.js WASM activation + translator-jobs.js routing check (Node VM).
if (engine?.available && typeof process !== "undefined" && process.versions?.node) {
  const vm = require("node:vm");
  const workerPath = appFile("import-worker.js");
  const workerSrc = fs.readFileSync(workerPath, "utf8");
  const workerBundleSrc = fs.readFileSync(appFile("worker-source.js"), "utf8");
  const expectedDirect = withGlobals({WaffleEngine: undefined}, () =>
    WaffleTranslators.import([{name: "worker.kicad_pcb", bytes: enc.encode(syntheticPcb)}], {translator: "kicad"}));
  const createWorkerCtx = (embedded, prelude = "") => {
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
      if (prelude) vm.runInContext(prelude, ctx, {filename: "engine-worker.js"});
      vm.runInContext(workerBundleSrc, ctx, {filename: "worker-source.js"});
      vm.runInContext(ctx.WaffleImportWorkerSource, ctx, {filename: "import-worker-embedded.js"});
    } else {
      vm.runInContext(workerSrc, ctx, {filename: "import-worker.js"});
    }
    return {ctx, out};
  };
  for (const embedded of [false, true]) {
    const {ctx, out} = createWorkerCtx(embedded, embedded ? engine.workerSource() : "");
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
    const cloned = structuredClone(last.value);
    assert.deepStrictEqual(normalize(cloned.model), normalize(expectedDirect.model), (embedded ? "embedded" : "static") + " worker model parity");
    assert.deepStrictEqual(normalizeReport(cloned.report), normalizeReport(expectedDirect.report), (embedded ? "embedded" : "static") + " worker report parity");
  }
  // Route through translator-jobs.js: verifies clean source() without engine, engine gating on detect/export vs import, and variant forwarding.
  require("../support/async-suite.cjs")(async () => {
    const page = vm.createContext({
      TextDecoder, TextEncoder, Uint8Array, ArrayBuffer,
      location: {href: "http://localhost/index.html"},
      Waffle, WaffleNavHost: {afterWorkspaceGesture: fn => fn()},
      WaffleSchAppearance, WaffleTranslatorRegistry, WaffleRevisionRecord
    });
    let lazyEngineCalls = 0, registeredWorker = null, lastAsked = null;
    page.WaffleLazy = {
      need: async () => {},
      engine: () => { lazyEngineCalls++; return async () => { page.WaffleEngine = engine; }; }
    };
    page.WaffleJobs = {work() {}, kind(def) { registeredWorker = def.worker; }};
    page.WaffleJobHost = {ask(kind, input) { lastAsked = {kind, input}; return Promise.resolve({ok: true}); }};
    for (const name of ["import-worker-client", "translator-jobs"])
      vm.runInContext(fs.readFileSync(appFile(name + ".js"), "utf8"), page, {filename: name + ".js"});
    page.WaffleImportWorkerSource = "/* worker */";
    assert.equal(registeredWorker.source(), "/* worker */", "source() has no leading newline when WaffleEngine is unloaded");
    // detect must NOT trigger WaffleLazy.engine()
    await page.WaffleImport.detect("a.kicad_pcb", enc.encode("(kicad_pcb)"));
    assert.equal(lazyEngineCalls, 0, "detect does not eagerly load WaffleEngine");
    // export must NOT trigger WaffleLazy.engine()
    await page.WaffleImport.export("kicad", Waffle.project("E", []), {});
    assert.equal(lazyEngineCalls, 0, "export does not eagerly load WaffleEngine");
    // translate-import MUST await WaffleLazy.engine() and forward variant into the job
    await page.WaffleImport.import([{name: "worker.kicad_pcb", bytes: enc.encode(syntheticPcb)}], {translator: "kicad"});
    assert.equal(lazyEngineCalls, 1, "import eagerly requests WaffleLazy.engine()");
    assert.equal(lastAsked.kind, "translate.import");
    assert.equal(lastAsked.input.variant, engine.variant, "translator-jobs forwards WaffleEngine.variant");
    assert.ok(registeredWorker.source().endsWith("/* worker */") && registeredWorker.source().length > "/* worker */".length,
      "source() prepends WaffleEngine.workerSource() once loaded");
    // Feed the exact job emitted by translator-jobs into a static import-worker.js and verify WASM runs.
    const {ctx, out} = createWorkerCtx(false);
    const buf = vm.runInContext("Uint8Array.from(bytes).buffer", Object.assign(ctx, {bytes: new Uint8Array(lastAsked.input.files[0].buffer)}));
    ctx.onmessage({data: {type: "solve", id: 2, work: "translate", job: {
      ...lastAsked.input, files: [{name: "worker.kicad_pcb", buffer: buf}]
    }}});
    const res = out.at(-1);
    assert.equal(res.type, "result", "translator-jobs routed worker failed: " + res.message);
    assert.ok(ctx.WaffleEngine?.available && ctx.WaffleEngine.stats.calls > 0, "translator-jobs routed worker ran WASM");
  });
}

console.log(engine?.available ? "kicad-wasm-parity: Wasm vs JS fallback parity ok (" + engine.variant + ")" : "kicad-wasm-parity: JS-only run ok");
