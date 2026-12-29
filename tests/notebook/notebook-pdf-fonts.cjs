"use strict";
const {deq, match, load} = require("../support/format2-test.cjs");
load("path-record", "pdf", "shared/pdf-fonts/vendor/dejavu-sans", "shared/pdf-fonts/vendor/stix-two-math", "math-font");
const P = WafflePDF; let loads = 0; P.registerTypeface("Sheet serif", () => (loads++, WaffleMathFont.bytes())); load("pdf-fonts", "print");
const type = P.fontOf('bold italic 14px "Sheet serif", serif'), target = WafflePDFFonts.typeface(type.key);
deq([P.fontOf("14px Helvetica").key, loads, type.synthBold, type.synthItalic, Boolean(target), P.fontOf('14px "SHEET SERIF"').key], ["H", 0, true, true, true, type.key]);
const rec = P.recorder(200, 90), c = rec.ctx; c.font = '18px "Sheet serif"'; const glyph = target.font().gid(65), mW = c.measureText("A").width;
c.fillText("AV", 8, 30); c.font = 'bold italic 18px "Sheet serif"'; c.fillText("AV", 70, 30); c.font = "16px sans-serif"; c.fillText("Ω", 10, 65);
const svg = P.svg(200, 90, rec.list); match(svg, /@font-face/);
const subset = WafflePDFFonts.parse(Buffer.from(svg.match(/base64,([A-Za-z0-9+/=]+)/)[1], "base64"));
deq([mW, loads, rec.list[1].synthBold, rec.list[1].m[2] > 0, subset.name, subset.gid(65), P.svg(30, 30, []).includes("@font-face")],
  [18 * target.font().advance(glyph) / target.font().unitsPerEm, 1, true, true, target.font().name, glyph, false]);
const d = P.document(); d.page(200, 90, rec.list); const out = Buffer.from(d.bytes({compress: false})).toString("latin1");
for (const pat of [/\+STIXTwoMath-Regular/, /\+DejaVuSans/, /BT \/F1 1 Tf 2 Tr/, /BT \/U 1 Tf/]) match(out, pat);
console.log("PASS notebook typefaces register lazily, retain measured advances and embed per-face subsets in PDF and SVG");
