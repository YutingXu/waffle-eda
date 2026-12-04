"use strict";
// Single-owner wrapper around app/packages/fab-outputs/gerber-parse.js (WaffleGerberParser).
// Keeps existing Node/JSC test imports and CLI usage intact without duplicating parser code.
const {appFile} = require("../support/app-source-paths.cjs");
require(appFile("gerber-parse.js"));
const P = globalThis.WaffleGerberParser;

// CLI: node tests/formats/gerber-compare.cjs <reference> <output> [--pixel=0.005]   (Gerber pair, or Excellon pair with --drill)
// Prints the comparison as JSON (no exit status: tests apply their own tolerances).
if (typeof require !== "undefined" && require.main === module && process.argv.length > 3) {
  const fs = require("node:fs"), [ref, out] = process.argv.slice(2).filter(a => !a.startsWith("--"));
  const pixel = +(process.argv.find(a => a.startsWith("--pixel="))?.slice(8) || .005);
  const read = f => fs.readFileSync(f, "utf8");
  if (process.argv.includes("--drill")) console.log(JSON.stringify(P.compareDrills(P.parseExcellon(read(ref)), P.parseExcellon(read(out)))));
  else {
    const r = P.compareLayer(read(ref), read(out), {pixel});
    console.log(JSON.stringify({layer: P.layerOf(ref), raw: {...r.raw, components: r.raw.components.count}, vector: r.vector,
      flashes: {ref: r.flashes.ref, out: r.flashes.out, matched: r.flashes.matched, maxPosDev: r.flashes.maxPosDev, maxSizeDev: r.flashes.maxSizeDev}, refStats: r.refStats, outStats: r.outStats}));
  }
}

module.exports = P;
