"use strict";
// Embedded Unicode fonts in WafflePDF (app/shared/pdf-fonts/pdf-fonts.js, app/shared/pdf-fonts/vendor/dejavu-sans.js): TrueType
// parsing, per-PDF subsetting, Type 0 / CIDFontType2 objects with ToUnicode, measurement, and
// the tiling helpers (WafflePDF.tiles/shift).
const assert = require("node:assert/strict");
for (const m of ["path-record", "pdf", "shared/pdf-fonts/vendor/dejavu-sans", "pdf-fonts"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const P = WafflePDF, F = WafflePDFFonts;

// ---- the vendored font parses and covers the symbols drawings need ----
const font = F.font();
assert(font, "DejaVu Sans parses");
assert.equal(font.unitsPerEm, 2048);
assert.equal(font.name, "DejaVuSans");
for (const ch of "AZaz09 µΩ±≤≥×°⌀→€√∅∞ПЖ✓") assert(font.gid(ch.codePointAt(0)) > 0, "glyph for " + ch);
assert(font.cellHeight>font.unitsPerEm);
const contours=ch=>font.contours(font.gid(ch.codePointAt(0)));
assert.equal(contours(" ").length,0);
assert.equal(contours("O").length,2,"outer contour and counter");
assert(contours("é").length>1 && contours("A").every(r=>r.length>=3),"simple and composite outlines");
assert.equal(font.gid(0x4e2d), 0, "CJK is outside the subset");
assert(P.embeddedFont === font, "pdf-fonts.js registers the font on load");
assert.equal(F.decode("V2FmZmxl").length, 6);
assert.equal(String.fromCharCode(...F.decode("V2FmZmxl")), "Waffle");

// ---- measuring uses the embedded advances ----
const r = P.runs("1 kΩ", "H");
assert.equal(r.runs.length, 1, "one run: Ω is in the font, not a stroke glyph");
assert.equal(r.runs[0].f, "U");
assert.equal(r.runs[0].g.length, 4);
const expect = [..."1 kΩ"].reduce((w, ch) => w + font.advance(font.gid(ch.codePointAt(0))) / 2048, 0);
assert(Math.abs(r.width - expect) < 1e-9);
assert.equal(P.runs("Bold", "HB").runs[0].f, "UB");

// ---- subsetting keeps glyph IDs, empties the rest and stays a valid sfnt ----
const used = [font.gid(65), font.gid(0x3a9)], sub = F.parse(font.subset(used));
assert(sub.bytes.length < font.bytes.length / 4, "subset is small: " + sub.bytes.length);
assert.equal(sub.numGlyphs, font.numGlyphs, "glyph IDs are kept");
assert.equal(sub.gid(65), font.gid(65));
assert.equal(sub.advance(font.gid(65)), font.advance(font.gid(65)));
{
  // Table checksums and the whole-font adjustment (0xB1B0AFBA).
  const b = font.subset(used), u32 = p => (b[p] << 24 >>> 0) + (b[p + 1] << 16 | b[p + 2] << 8 | b[p + 3]);
  let total = 0;
  for (let i = 0; i < b.length; i += 4) total = total + u32(i) >>> 0;
  assert.equal(total, 0xb1b0afba, "checkSumAdjustment");
}

// ---- a PDF with text: Type 0 font, FontFile2, ToUnicode, widths; deterministic ----
function pdfOf(lines, compress = false) {
  const rec = [];
  for (const [i, t] of lines.entries()) {
    const g = P.runs(t, "H").runs[0];
    rec.push({k: "t", f: "U", s: "", u: g.u, g: g.g, m: [10, 0, 0, -10, 20, 40 + 20 * i], c: [0, 0, 0, 1], a: 1, sw: 0, clip: null});
  }
  rec.push({k: "p", d: [0, 10, 10, 1, 100, 10, 1, 100, 100, 3], c: [0, 0, 0, 1], a: 1, w: 1, cap: "butt", join: "miter"});
  const doc = P.document({title: "Fonts", compress});
  doc.page(595.28, 841.89, rec);
  return doc.bytes();
}
const bytes = pdfOf(["R1 10 kΩ ±1 %", "⌀0.8 mm ≤ 2 µA"]), text = String.fromCharCode(...bytes);
assert.match(text, /\/Subtype \/Type0 \/BaseFont \/[A-Z]{6}\+DejaVuSans \/Encoding \/Identity-H/);
assert.match(text, /\/Subtype \/CIDFontType2/);
assert.match(text, /\/CIDToGIDMap \/Identity/);
assert.match(text, /\/FontFile2 \d+ 0 R/);
assert.match(text, /\/ToUnicode \d+ 0 R/);
assert.doesNotMatch(text, /\/BaseFont \/Helvetica/, "no standard-14 font when the embedded one is used");
assert.match(text, /\/MediaBox \[0 0 595\.28 841\.89\]/);
assert.match(text, /<[0-9a-f]{8,}> Tj/, "hex glyph strings");
const ohm = font.gid(0x3a9).toString(16).toUpperCase().padStart(4, "0");
assert(text.includes("<" + ohm + "> <03A9>"), "ToUnicode maps Ω back to U+03A9");
// The embedded program is the subset: its declared length is small and it starts as an sfnt.
const m = /\/Length1 (\d+) \/Length (\d+) >>\nstream\n/.exec(text);
assert(m && +m[1] < 30000, "subset program " + (m && m[1]) + " bytes");
const start = text.indexOf(m[0]) + m[0].length;
assert.deepEqual([...bytes.subarray(start, start + 4)], [0, 1, 0, 0], "uncompressed FontFile2 is a TrueType sfnt");
assert.deepEqual(pdfOf(["R1 10 kΩ ±1 %", "⌀0.8 mm ≤ 2 µA"]), bytes, "deterministic");
assert(pdfOf(["R1 10 kΩ"], true).length < bytes.length, "compressed");

// ---- tiling helpers ----
const grid = P.tiles(1000, 500, [20, 20, 420, 300], 10);
assert.equal(grid[0].cols, 3); assert.equal(grid[0].rows, 2); assert.equal(grid.length, 6);
assert.deepEqual([grid[1].x, grid[1].y, grid[3].x, grid[3].y], [390, 0, 0, 270]);
assert.equal(P.tiles(100, 100, [0, 0, 200, 200]).length, 1, "a small drawing is one tile");
const op = {k: "p", d: [0, 1, 2, 2, 1, 1, 2, 2, 3, 3, 3], c: [0, 0, 0, 1], a: 1, clip: {d: [0, 0, 0, 1, 5, 5, 3], parent: null}};
const [moved] = P.shift([op], 10, 20, [0, 0, 50, 50]);
assert.deepEqual(moved.d, [0, 11, 22, 2, 11, 21, 12, 22, 13, 23, 3]);
assert.deepEqual(moved.clip.d, [0, 10, 20, 1, 15, 25, 3]);
assert.deepEqual(moved.clip.parent.d.slice(0, 3), [0, 0, 0], "tile clip at the root of the chain");
assert.equal(op.d[1], 1, "the source list is unchanged");
assert.deepEqual(P.counts([op, {k: "t"}, {k: "i"}]), {paths: 1, text: 1, images: 1});
// Without a font, text falls back to the standard 14 fonts again.
P.useFont(null);
assert.equal(P.runs("AB", "H").width, 1.334);
assert(F.install());

// The glyf decoder (truetype.js) both font readers use: simple and composite outlines,
// point-matched and scaled components, and malformed glyphs it refuses.
{
  const T = WaffleTrueType, w16 = (out, v) => out.push(v >> 8 & 255, v & 255);
  const simple = contours => {
    const out = []; w16(out, contours.length); for (let i = 0; i < 4; i++) w16(out, 0);
    let end = -1; for (const c of contours) w16(out, end += c.length);
    w16(out, 0);
    const pts = contours.flat(); pts.forEach(q => out.push(q[2] ? 1 : 0));
    for (const k of [0, 1]) { let at = 0; for (const q of pts) { w16(out, q[k] - at & 0xffff); at = q[k]; } }
    return out;
  };
  const composite = parts => {
    const out = []; w16(out, 0xffff); for (let i = 0; i < 4; i++) w16(out, 0);
    parts.forEach((c, i) => {
      w16(out, c.flags | (c.bytes ? 0 : 1) | (i < parts.length - 1 ? 32 : 0)); w16(out, c.gid);
      if (c.bytes) out.push(c.e & 255, c.f & 255); else { w16(out, c.e & 0xffff); w16(out, c.f & 0xffff); }
      if (c.flags & 8) w16(out, c.scale);
    });
    return out;
  };
  const font = glyphs => {
    const offsets = [0], all = [];
    for (const g of glyphs) { all.push(...g); offsets.push(all.length); }
    return {bytes: Uint8Array.from(all), offsets: Uint32Array.from(offsets)};
  };
  const lines = {simple: c => c, place: (ls, a, b, c, d, dx, dy) => ls.map(l => l.map(([x, y, on]) => [a * x + c * y + dx, b * x + d * y + dy, on]))};
  const square = [[[0, 0, true], [100, 0, true], [100, 100, false], [0, 100, true]]];
  const XY = 2, ROUND = 4, SCALE = 8, SCALED_OFFSET = 2048;
  const chain = Array.from({length: 14}, (_, i) => composite([{flags: XY, gid: 5 + i + 1, e: 0, f: 0}]));
  const {bytes, offsets} = font([
    [],                                                                                              // 0 empty
    simple(square),                                                                                  // 1
    composite([{flags: XY | ROUND | SCALE | SCALED_OFFSET, gid: 1, e: 11, f: -20, scale: 8192},     // 2: half size, offset scaled and rounded
      {flags: 0, gid: 1, e: 2, f: 0}]),                                                              //    then point 0 on the glyph's point 2
    composite([{flags: XY, gid: 3, e: 0, f: 0}]),                                                    // 3 refers to itself
    simple([[[0, 0, true], [5, 5, true], [9, 0, true]]]).slice(0, 15),                               // 4 truncated
    ...chain, simple(square)                                                                         // 5..19 nested 15 deep
  ]);
  const outline = g => T.outline(bytes, 0, offsets, g, lines);
  assert.deepEqual(outline(0), []);
  assert.deepEqual(outline(1), square);
  assert.deepEqual(outline(2), [[[6, -10, true], [56, -10, true], [56, 40, false], [6, 40, true]],
    [[56, 40, true], [156, 40, true], [156, 140, false], [56, 140, true]]]);
  assert.throws(() => outline(3), /Invalid composite glyph/, "a cycle");
  assert.throws(() => outline(4), /Truncated glyph/);
  assert.throws(() => outline(5), /Invalid composite glyph/, "too deep");
  assert.deepEqual(outline(8), square, "twelve levels are fine");
  assert.throws(() => outline(99), /Invalid composite glyph/, "no such glyph");
  assert.throws(() => T.outline(bytes, 0, Uint32Array.from([0, bytes.length + 4]), 0, lines), /Invalid glyph bounds/);
  const one = g => font([g]), bad = (g, re) => { const f = one(g); assert.throws(() => T.outline(f.bytes, 0, f.offsets, 0, lines), re); };
  const repeat = simple([[[0, 0, true], [5, 5, true]]]); repeat[14] = 1 | 8; repeat.splice(15, 0, 5);
  bad(repeat, /Invalid glyph flag repeat/);
  const unordered = simple([[[0, 0, true], [5, 5, true]], [[1, 1, true], [2, 2, true]]]); unordered[13] = 0;
  bad(unordered, /Invalid glyph contours/);
  const big = font([simple([Array.from({length: 1000}, (_, i) => [i, i % 7, true])]), composite(Array.from({length: 33}, () => ({flags: XY, gid: 0, e: 0, f: 0})))]);
  assert.throws(() => T.outline(big.bytes, 0, big.offsets, 1, lines), /Invalid glyph contours/, "the point budget");
  const many = Array.from({length: 130}, (_, i) => [i, 2 * i, true]), wide = font([simple([many]), simple(square), composite([{flags: XY, gid: 0, e: -3, f: -128, bytes: true}, {flags: 0, gid: 1, e: 129, f: 0, bytes: true}])]);
  const placed = T.outline(wide.bytes, 0, wide.offsets, 2, lines);
  assert.deepEqual([placed[0][0], placed[1][0]], [[-3, -128, true], [126, 130, true]], "byte offsets are signed, byte point numbers unsigned");
  // pdf-fonts flattens each component before placing it; math-font places the points.
  assert.deepEqual(T.outline(bytes, 0, offsets, 2, {simple: c => c.map(l => l.length), place: (ls, ...m) => ls.map(n => [n, ...m])}), [[4, 0.5, 0, 0, 0.5, 6, -10], [4, 1, 0, 0, 1, 56, 40]]);
}

// ---- every translator worker bundle that holds the reader can decode an embedded font ----
// A worker runs its bundle's files in order with no require, so the bundle must hold truetype.js
// itself (an Altium text's embedded TrueType font otherwise imports as a substitute font).
{
  const fs = require("node:fs"), vm = require("node:vm"), {appFile} = require("../support/app-source-paths.cjs");
  const table = {};
  vm.runInContext(fs.readFileSync(appFile("translator-worker-modules.js"), "utf8"), vm.createContext({globalThis: table}));
  const bundles = Object.entries(table.WaffleTranslatorWorkerModules).filter(([, files]) => files.includes("shared/pdf-fonts/pdf-fonts.js"));
  assert(bundles.length > 1, "the Altium readers and PDF outputs carry pdf-fonts.js");
  const bytes = font.subset([font.gid(65)]);
  for (const [bundle, files] of bundles) {
    const w = vm.createContext({console, TextDecoder, TextEncoder});
    w.globalThis = w.self = w;
    for (const file of files) vm.runInContext(fs.readFileSync(appFile(file), "utf8"), w, {filename: file});
    w.bytes = bytes;
    const rings = vm.runInContext("(() => { const f = WafflePDFFonts.parse(bytes); return f.contours(f.gid(65)).length; })()", w);
    assert(rings > 0, bundle + " decodes a glyph from an embedded font");
  }
}
console.log("pdf-fonts ok");
