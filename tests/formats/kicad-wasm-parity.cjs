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

function compareSexpr(bytesOrText, label) {
  const bytes = bytesOrText instanceof Uint8Array ? bytesOrText : enc.encode(bytesOrText);
  const wasmVal = WaffleSexpr.parse(bytes);
  const jsVal = withGlobals({WaffleEngine: undefined}, () => WaffleSexpr.parse(bytes));
  assert.deepStrictEqual(wasmVal, jsVal, "S-expr parity: " + label);
}

function compareSexprError(bytesOrText, label) {
  const bytes = bytesOrText instanceof Uint8Array ? bytesOrText : enc.encode(bytesOrText);
  let wasmErr = null, jsErr = null;
  try { WaffleSexpr.parse(bytes, {pts: true, pcb: true}); } catch (e) { wasmErr = e.message; }
  try { withGlobals({WaffleEngine: undefined}, () => WaffleSexpr.parse(bytes, {pts: true, pcb: true})); } catch (e) { jsErr = e.message; }
  assert.ok(jsErr, "expected JS error on " + label);
  assert.equal(wasmErr, jsErr, "S-expr error parity: " + label);
}

function compareImport(files, name, opts = {}) {
  const wasm = WaffleTranslators.import(files, {name, source_rules: "use", translator: "kicad", ...opts});
  const js = withGlobals({WaffleEngine: undefined}, () =>
    WaffleTranslators.import(files, {name, source_rules: "use", translator: "kicad", ...opts}));
  assert.deepStrictEqual(normalize(wasm.model), normalize(js.model), name + ": model mismatch");
  assert.deepStrictEqual(normalizeReport(wasm.report), normalizeReport(js.report), name + ": report mismatch");
  assert.deepStrictEqual(normalize(wasm.provenance), normalize(js.provenance), name + ": provenance mismatch");
  return wasm;
}

// 1. Direct S-expression syntax, escapes, Unicode, BOM, comments, and error parity.
compareSexpr('(root "a\\"b\\\\c" "\\a\\b\\f\\n\\r\\t\\v" "\\x41\\xff\\xag" "\\101\\377\\777\\8" "\\q\\xG" "emoji \u{1F600} café")', "escapes+unicode");
compareSexpr("# comment 1\n  # comment 2\n(kicad_pcb (net 1 #PWR01) #inline \"#quoted\")", "comments");
compareSexpr(Uint8Array.from([0xEF, 0xBB, 0xBF, ...enc.encode('(kicad_pcb (version 20240108) (a "<<<<<<<"))')]), "bom+quoted-conflict");
// Invalid UTF-8 bytes must cleanly fall back to JS TextDecoder semantics.
if (engine?.available) {
  const before = engine.stats.fallbacks;
  compareSexpr(Uint8Array.from([40, 97, 32, 34, 0xFF, 0xFE, 34, 41]), "invalid-utf8-fallback");
  assert.ok(engine.stats.fallbacks > before, "invalid UTF-8 triggers engine fallback cleanly");
}
// Exact error message & UTF-16 offset parity.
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

// 3. Comprehensive synthetic PCB covering all fast-path records, deferred fp_line dedup,
//    slow-path fallbacks, sibling audit indices, escaped net collisions, zones, DRU, and libraries.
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
    (fp_line (start -1 -0.5) (end 1 -0.5) (stroke (width 0.12) (type solid)) (layer "F.SilkS") (uuid "aaaaaaaa-0000-4000-8000-000000000001"))
    (fp_line (start 1 -0.5) (end 1 0.5) (stroke (width 0.12) (type default)) (layer "F.Silkscreen") (uuid "aaaaaaaa-0000-4000-8000-000000000002"))
    (fp_line (start 1 0.5) (end -1 0.5) (width 0.1) (layer "F.Fab"))
    (fp_line (start -1 0.5) (end -1 -0.5) (stroke (width 0.1) (type dash)) (layer "F.SilkS"))
    (fp_line (start -0.5 0) (end 0.5 0) (width 0.1) (layer "F.CrtYd") locked)
    (fp_rect (start -0.8 -0.4) (end 0.8 0.4) (stroke (width 0.05) (type solid)) (layer "F.Fab"))
    (pad "1" smd roundrect (at -0.75 0) (size 0.8 0.9) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (net 1 "GND"))
    (pad "2" smd roundrect (at 0.75 0) (size 0.8 0.9) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (net 3 "unconnected-(R1-Pad2)"))
  )
  (footprint "Lib:R_0603" (layer "F.Cu") (at 20 10 90) (uuid "11111111-1111-4000-8000-000000000002")
    (property "Reference" "R2" (at 0 -1.5 90) (layer "F.SilkS"))
    (property "Value" "10k" (at 0 1.5 90) (layer "F.Fab"))
    (fp_line (start -1 -0.5) (end 1 -0.5) (stroke (width 0.12) (type solid)) (layer "F.SilkS") (uuid "bbbbbbbb-0000-4000-8000-000000000001"))
    (fp_line (start 1 -0.5) (end 1 0.5) (stroke (width 0.12) (type solid)) (layer "F.SilkS") (uuid "bbbbbbbb-0000-4000-8000-000000000002"))
    (fp_line (start 1 0.5) (end -1 0.5) (width 0.1) (layer "F.Fab"))
    (fp_line (start -1 0.5) (end -1 -0.5) (stroke (width 0.1) (type dash)) (layer "F.SilkS"))
    (fp_line (start -0.5 0) (end 0.5 0) (width 0.1) (layer "F.CrtYd") locked)
    (fp_rect (start -0.8 -0.4) (end 0.8 0.4) (stroke (width 0.05) (type solid)) (layer "F.Fab"))
    (pad "1" smd roundrect (at -0.75 0 90) (size 0.8 0.9) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (net 2 "/A{slash}B"))
    (pad "2" smd roundrect (at 0.75 0 90) (size 0.8 0.9) (layers "F.Cu" "F.Paste" "F.Mask") (roundrect_rratio 0.25) (net 4 "unconnected-(R2-Pad2)"))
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

// Verify the two identical R_0603 footprints shared one definition (deferred fp_line dedup!).
const synthBoard = synthImported.model.documents.find(d => d.kind === "pcb");
const r1 = synthBoard.items.find(i => i.kind === "part" && i.ref === "R1");
const r2 = synthBoard.items.find(i => i.kind === "part" && i.ref === "R2");
const r3 = synthBoard.items.find(i => i.kind === "part" && i.ref === "R3");
assert.equal(r1.def, r2.def, "identical footprints share one definition even with F.SilkS vs F.Silkscreen");
assert.notEqual(r1.def, r3.def, "bottom-side footprint with different shapes gets its own definition");

// 4. Library (.kicad_sym + .kicad_mod) parity.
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
const libWasm = WaffleImportFormats.readSet(libFiles);
const libJs = withGlobals({WaffleEngine: undefined}, () => WaffleImportFormats.readSet(libFiles));
assert.deepStrictEqual(normalize(libWasm), normalize(libJs), "KiCad library parity");

// 5. Round-trip export -> re-import parity (WASM vs JS).
const legacyDemo = Waffle.validate(WaffleTranslatorProvenance.toLegacy(demoImported.model, demoImported.provenance));
const demoPcb = legacyDemo.documents.find(d => d.kind === "pcb");
const exportedPcb = WaffleKiCad.exportBoard(legacyDemo, demoPcb.id);
compareImport([{name: "roundtrip.kicad_pcb", bytes: enc.encode(exportedPcb.content)}], "roundtrip");

// 6. Verify MVP and SIMD128 variants produce bit-identical trees when both are available.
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

console.log(engine?.available ? "kicad-wasm-parity: Wasm vs JS fallback parity ok (" + engine.variant + ")" : "kicad-wasm-parity: JS-only run ok");
