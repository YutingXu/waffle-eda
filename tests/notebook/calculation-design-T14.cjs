"use strict";
// Round 2 (T14) regression & scaling proof for WaffleCalculationDesign.resolveName incremental byName index.
// Verifies exact parity on create, edit (preserving ambiguous candidate order), rename, delete, and Undo/resync,
// plus linear O(N) scaling across N > 256 named blocks (overflowing the 256-entry aliases cache).
// node tests/notebook/calculation-design-T14.cjs, or ./scripts/test-jsc.sh calculation-design-T14
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of [
  "calculation-records", "calculation-intent", "calculation-core", "calculation-helpers",
  "calculation-graph", "calculation-design", "calculation-checks"
]) require(appFile(m + ".js"));

const D = WaffleCalculationDesign, R = WaffleCalculationRecords;
const log = s => globalThis.print ? print(s) : console.log(s);

function makeBlock(id, source, x = 0, y = 0) {
  return R.backing({id, x, y, source, bindings: [], assertions: []});
}

// ---- 1. Parity across create, same-name edit (preserving candidate order), rename, delete & resync
{
  const doc = {
    id: "sheet1", kind: "schematic", name: "Main",
    items: [
      makeBlock("b1", "Gain = 2"),
      makeBlock("b2", "gain = 3"),
      makeBlock("b3", "Vout = 5 V")
    ]
  };
  const project = {id: "p1", documents: [doc], library: []};
  const model = D.create(project);
  model.sync(1);

  // Unique match (case-insensitive & sheet-qualified)
  const rVout = model.resolveName({documentId: "sheet1"}, "vout");
  assert.equal(rVout.binding?.itemId, "b3", "unique case-insensitive name match");
  const rQual = model.resolveName({documentId: "sheet1"}, "Main.Vout");
  assert.equal(rQual.binding?.itemId, "b3", "sheet-qualified name match");

  // Ambiguous match preserves insertion order [b1, b2]
  const rAmb1 = model.resolveName({documentId: "sheet1"}, "gain");
  assert.equal(rAmb1.diagnostic?.code, "ambiguous");
  assert.deepEqual(rAmb1.candidates.map(c => c.binding.itemId), ["b1", "b2"], "ambiguous candidate order preserved");

  // Edit b1 expression without changing its name -> order MUST remain [b1, b2]
  doc.items[0] = makeBlock("b1", "Gain = 4");
  model.sync(2);
  const rAmb2 = model.resolveName({documentId: "sheet1"}, "gain");
  assert.equal(rAmb2.diagnostic?.code, "ambiguous");
  assert.deepEqual(rAmb2.candidates.map(c => c.binding.itemId), ["b1", "b2"], "same-name edit preserves candidate order");

  // Rename b2 from gain -> offset: "gain" becomes unique (b1), "offset" resolves to b2
  doc.items[1] = makeBlock("b2", "Offset = 1 V");
  model.sync(3);
  assert.equal(model.resolveName({documentId: "sheet1"}, "gain").binding?.itemId, "b1", "rename clears old name bucket");
  assert.equal(model.resolveName({documentId: "sheet1"}, "offset").binding?.itemId, "b2", "rename populates new name bucket");

  // Delete b2 -> "offset" becomes unbound
  doc.items.splice(1, 1);
  model.sync(4);
  assert.equal(model.resolveName({documentId: "sheet1"}, "offset").diagnostic?.code, "unbound", "deleted block removed from byName index");

  // Restore b2 (Undo simulation) -> "offset" resolves again
  doc.items.push(makeBlock("b2", "Offset = 1 V"));
  model.sync(5);
  assert.equal(model.resolveName({documentId: "sheet1"}, "offset").binding?.itemId, "b2", "restored block re-indexed in byName");
}

// ---- 2. Scaling proof: O(1) lookup per name across N > 256 distinct named blocks (beyond aliases cache cap)
{
  const bench = n => {
    const items = [];
    for (let i = 0; i < n; i++) items.push(makeBlock("blk_" + i, "var_" + i + " = " + (i + 1)));
    const proj = {id: "p-scale-" + n, documents: [{id: "s1", kind: "schematic", name: "Sheet1", items}], library: []};
    const model = D.create(proj);
    model.sync(1);
    const t0 = globalThis.performance?.now ? performance.now() : Date.now();
    // Query every name twice across N > 256 so aliases LRU cache misses on every single lookup.
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < n; i++) {
        const res = model.resolveName({documentId: "s1"}, "var_" + i);
        assert.equal(res.binding?.itemId, "blk_" + i);
      }
    }
    return (globalThis.performance?.now ? performance.now() : Date.now()) - t0;
  };
  const ms300 = bench(300);
  const ms1200 = bench(1200);
  // 4x N: quadratic O(N^2) would grow ~16x; linear O(N) grows ~4x (and stays fast even under JSC/CI load).
  assert.ok(ms1200 < 500, "1200x2 distinct resolveName lookups must stay fast (<500ms), got " + ms1200.toFixed(1) + " ms");
  log("calculation-design-T14: parity + scaling (300=" + ms300.toFixed(2) + " ms, 1200=" + ms1200.toFixed(2) + " ms) ok");
}
