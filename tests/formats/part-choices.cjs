"use strict";
const assert = require("node:assert/strict");

require("../../app/shared/encoding-crypto/base64.js");
require("../../app/shared/encoding-crypto/uuid-v7.js");
require("../../app/kernel/model/model.js");
require("../../app/kernel/format2/format-2-codec.js");
require("../../app/kernel/format2/format-2-units.js");
require("../../app/kernel/format2/format-2-values.js");
require("../../app/kernel/format2/format-2-model.js");
require("../../app/packages/library/parts.js");
require("../../app/shared/encoding-crypto/zip.js");
require("../../app/packages/bom/part-choices.js");
require("../../app/packages/bom/bom.js");
require("../../app/packages/bom/bom-optimiser.js");

const A = Waffle, PC = WafflePartChoices, B = WaffleBOM, O = WaffleBOMOptimiser, M = WaffleFormat2Model;

async function main() {
  // 1. Unit tests for WafflePartChoices CRUD, ranking, validation, primary sync.
  {
    assert.deepEqual(PC.validate([]), []);
    assert.throws(() => PC.validate("bad"), /list/i);
    assert.throws(() => PC.validate([{mpn: ""}]), /manufacturer part number/i);
    assert.throws(() => PC.validate([{mpn: "RC0603FR-0710KL", status: "bogus"}]), /invalid status/i);
    const validList = PC.validate([
      {id: "pc-1", mpn: "RC0603FR-0710KL", manufacturer: "Yageo", supplier: "DigiKey", supplierPn: "311-10.0KHRCT-ND", rank: 1, status: "preferred"},
      {id: "pc-2", mpn: "ERJ-3EKF1002V", manufacturer: "Panasonic", rank: 2, status: "alternate", note: "Second source"}
    ]);
    assert.equal(validList.length, 2);

    const def = {id: "d-res", name: "R_0603", parameters: {}};
    PC.add(def, {mpn: "RC0603FR-0710KL", manufacturer: "Yageo", supplier: "Mouser", supplierPn: "603-RC0603FR-0710KL", status: "preferred"});
    PC.add(def, {mpn: "ERJ-3EKF1002V", manufacturer: "Panasonic", supplier: "DigiKey", supplierPn: "P10.0KHCT-ND", status: "approved"});
    PC.add(def, {mpn: "CRCW060310K0FKEA", manufacturer: "Vishay", status: "do-not-use"});
    assert.equal(def.partChoices.length, 3);
    assert.deepEqual(def.partChoices.map(c => c.rank), [1, 2, 3]);
    assert.equal(def.parameters["Manufacturer Part Number"], "RC0603FR-0710KL");
    assert.equal(def.parameters.Manufacturer, "Yageo");
    assert.equal(def.parameters.Supplier, "Mouser");
    assert.equal(def.parameters["Supplier Part Number"], "603-RC0603FR-0710KL");

    // Promote rank #2 to rank #1 and verify primary parameters follow.
    PC.promote(def, 1);
    assert.equal(def.partChoices[0].mpn, "ERJ-3EKF1002V");
    assert.equal(def.partChoices[0].rank, 1);
    assert.equal(def.parameters["Manufacturer Part Number"], "ERJ-3EKF1002V");
    assert.equal(def.parameters.Manufacturer, "Panasonic");
    assert.equal(def.parameters.Supplier, "DigiKey");
    assert.equal(def.parameters["Supplier Part Number"], "P10.0KHCT-ND");

    // Move down and verify re-ranking.
    PC.move(def, 0, 1);
    assert.equal(def.partChoices[0].mpn, "RC0603FR-0710KL");
    assert.deepEqual(def.partChoices.map(c => c.rank), [1, 2, 3]);

    // Usable skips do-not-use.
    const usable = PC.usable(def.partChoices);
    assert.deepEqual(usable.map(c => c.mpn), ["RC0603FR-0710KL", "ERJ-3EKF1002V"]);
    assert.ok(PC.formatSummary(def.partChoices).includes("RC0603FR-0710KL"));
    assert.equal(PC.formatAlternates(def.partChoices), "ERJ-3EKF1002V (Panasonic)");

    // Remove rank #1 -> next choice becomes rank #1 and updates primary params.
    PC.remove(def, 0);
    assert.equal(def.partChoices.length, 2);
    assert.equal(def.partChoices[0].mpn, "ERJ-3EKF1002V");
    assert.equal(def.parameters["Manufacturer Part Number"], "ERJ-3EKF1002V");

    // Resolve precedence: item.partChoices overrides def.partChoices; unset item falls back to def.partChoices;
    // when neither has partChoices, derives from primary MPN parameter + def.related alternates.
    const itemOverride = {
      id: "i-r1", kind: "part", ref: "R1", def: def.id,
      partChoices: [{id: "pc-i1", mpn: "RT0603FRE0710KL", manufacturer: "Yageo", rank: 1, status: "preferred"}]
    };
    assert.deepEqual(PC.resolve(itemOverride, def).map(c => c.mpn), ["RT0603FRE0710KL"]);

    const itemInherit = {id: "i-r2", kind: "part", ref: "R2", def: def.id};
    assert.deepEqual(PC.resolve(itemInherit, def).map(c => c.mpn), ["ERJ-3EKF1002V", "CRCW060310K0FKEA"]);

    const derivedDef = {
      id: "d-rel", name: "R_REL",
      parameters: {"Manufacturer Part Number": "BASE-10K", Manufacturer: "Yageo"},
      related: [{kind: "alternate", mpn: "MCR03EZPFX1002", manufacturer: "ROHM", note: "Pin-compatible"}]
    };
    const derived = PC.resolve({id: "i-r3", kind: "part", ref: "R3", def: derivedDef.id}, derivedDef);
    assert.deepEqual(derived.map(c => c.mpn), ["BASE-10K", "MCR03EZPFX1002"]);
    assert.deepEqual(derived.map(c => c.rank), [1, 2]);
    assert.ok(derived.every(c => c.derived));

    // Regression: PC.set() must strip derived:true before validate() so editing a part
    // that already has an MPN parameter succeeds cleanly.
    const saved = PC.set(derivedDef, [...derived, {mpn: "THIRD-10K", manufacturer: "Vishay", status: "backup"}]);
    assert.equal(saved.length, 3);
    assert.ok(saved.every(c => !("derived" in c)), "derived flag stripped on persistence");
    assert.deepEqual(derivedDef.partChoices.map(c => c.mpn), ["BASE-10K", "MCR03EZPFX1002", "THIRD-10K"]);
  }

  // 2. Model validation and Format-2 round-trip persistence.
  {
    const proj = WaffleParts.example();
    const [sch] = proj.documents;
    const r1 = sch.items.find(i => i.ref === "R1");
    const rDef = proj.library.find(d => d.id === r1.def);
    PC.set(rDef, [
      {id: "pc-d1", mpn: "RC0603FR-0710KL", manufacturer: "Yageo", supplier: "LCSC", supplierPn: "C25804", rank: 1, status: "preferred"},
      {id: "pc-d2", mpn: "ERJ-3EKF1002V", manufacturer: "Panasonic", supplier: "LCSC", supplierPn: "C100201", rank: 2, status: "approved"}
    ], {syncPrimary: true});
    PC.set(r1, [
      {id: "pc-r1", mpn: "RT0603FRE0710KL", manufacturer: "Yageo", rank: 1, status: "preferred", note: "Thin film override"},
      {id: "pc-r2", mpn: "RC0603FR-0710KL", manufacturer: "Yageo", rank: 2, status: "alternate"}
    ], {syncPrimary: true});

    assert.equal(A.validate(proj), proj, "valid partChoices pass model validation");

    const bad = A.clone(proj);
    bad.library.find(d => d.id === rDef.id).partChoices = [{mpn: ""}];
    assert.throws(() => A.validate(bad), /Invalid Waffle editor model/, "empty MPN rejected by model validation");

    const badStatus = A.clone(proj);
    badStatus.documents[0].items.find(i => i.ref === "R1").partChoices = [{mpn: "ABC", status: "nope"}];
    assert.throws(() => A.validate(badStatus), /Invalid Waffle editor model/, "unknown status rejected by model validation");

    // Format-2 round-trip (library definition and schematic document item).
    const libFile = M.createLibrary(rDef, {});
    const rtDef = M.library(libFile, {});
    const docFile = M.createDocument(sch, {});
    const rtDoc = M.document(docFile, {});
    const rtR1 = rtDoc.items.find(i => i.ref === "R1");
    assert.deepEqual(rtDef.partChoices.map(c => [c.mpn, c.rank, c.status, c.supplierPn]), [
      ["RC0603FR-0710KL", 1, "preferred", "C25804"],
      ["ERJ-3EKF1002V", 2, "approved", "C100201"]
    ]);
    assert.deepEqual(rtR1.partChoices.map(c => [c.mpn, c.rank, c.note]), [
      ["RT0603FRE0710KL", 1, "Thin film override"],
      ["RC0603FR-0710KL", 2, undefined]
    ]);
  }

  // 3. BOM collection, built-in partChoices / alternates columns, and CSV export.
  {
    const proj = WaffleParts.example();
    const [sch] = proj.documents;
    const r1 = sch.items.find(i => i.ref === "R1");
    r1.parameters = {}; // verify rank #1 populates MPN / Manufacturer / Supplier / SupplierPn
    const rDef = proj.library.find(d => d.id === r1.def);
    rDef.parameters = {};
    PC.set(r1, [
      {id: "pc-1", mpn: "RC0603FR-0710KL", manufacturer: "Yageo", supplier: "LCSC", supplierPn: "C25804", rank: 1, status: "preferred"},
      {id: "pc-2", mpn: "ERJ-3EKF1002V", manufacturer: "Panasonic", supplier: "DigiKey", supplierPn: "P10KHCT-ND", rank: 2, status: "alternate"},
      {id: "pc-3", mpn: "CRCW060310K0FKEA", manufacturer: "Vishay", rank: 3, status: "do-not-use"}
    ], {syncPrimary: false});

    const collected = B.collect(proj, {source: "schematic"});
    const entry = collected.parts.find(p => p.ref === "R1");
    assert.equal(entry.mpn, "RC0603FR-0710KL");
    assert.equal(entry.manufacturer, "Yageo");
    assert.equal(entry.supplier, "LCSC");
    assert.equal(entry.supplierPn, "C25804");
    assert.equal(entry.partChoices.length, 3);

    const rows = B.build(collected, {
      columns: ["designator", "comment", "mpn", "partChoices", "alternates"]
    });
    const row = rows.find(r => r.refs.includes("R1"));
    assert.ok(row, "R1 row exists");
    assert.equal(row.values.mpn, "RC0603FR-0710KL");
    assert.ok(row.values.partChoices.includes("#1 RC0603FR-0710KL"));
    assert.ok(row.values.partChoices.includes("#2 ERJ-3EKF1002V"));
    assert.equal(row.values.alternates, "ERJ-3EKF1002V (Panasonic)");

    const rep = B.report(proj, {
      source: "schematic",
      columns: ["designator", "comment", "mpn", "partChoices", "alternates"]
    });
    const csv = B.csv(rep);
    assert.ok(csv.includes("Part Choices") && csv.includes("Alternates"));
    assert.ok(csv.includes("ERJ-3EKF1002V"));
  }

  // 4. BOM Optimiser: checks + ranked choice fallback during pricing & cost.
  {
    const proj = WaffleParts.example();
    const [sch] = proj.documents;
    const r1 = sch.items.find(i => i.ref === "R1");
    const r2 = sch.items.find(i => i.ref === "R2");
    const c1 = sch.items.find(i => i.ref === "C1");

    // R1: rank #1 is out of stock, rank #2 is do-not-use, rank #3 is in stock & active!
    PC.set(r1, [
      {id: "pc-a", mpn: "OOS-10K", manufacturer: "Alpha", rank: 1, status: "preferred"},
      {id: "pc-b", mpn: "DNU-10K", manufacturer: "Beta", rank: 2, status: "do-not-use"},
      {id: "pc-c", mpn: "GOOD-10K", manufacturer: "Gamma", rank: 3, status: "alternate"}
    ], {syncPrimary: true});

    // R2: rank #1 is EOL, rank #2 is in stock & active!
    PC.set(r2, [
      {id: "pc-d", mpn: "EOL-10K", manufacturer: "Delta", rank: 1, status: "preferred"},
      {id: "pc-e", mpn: "FRESH-10K", manufacturer: "Epsilon", rank: 2, status: "approved"}
    ], {syncPrimary: true});

    // C1: all choices marked do-not-use -> triggers choices-dnu check!
    PC.set(c1, [
      {id: "pc-f", mpn: "BAD-CAP", manufacturer: "Zeta", rank: 1, status: "do-not-use"}
    ], {syncPrimary: false});
    c1.parameters = {};

    const an = O.analyse(proj, {source: "schematic"});
    const dnuCheck = an.checks.find(c => c.id === "choices-dnu");
    assert.ok(dnuCheck, "choices-dnu check fires when all choices are do-not-use");
    assert.ok(dnuCheck.items.some(it => it.refs.includes("C1")));

    // Check optimisedLines forwards partChoices.
    const optRows = O.optimisedLines(an, []);
    const optR1 = optRows.find(r => r.refs.includes("R1"));
    assert.ok(optR1 && optR1.partChoices.length === 3, "optimisedLines preserves partChoices");

    // Fake supplier catalog:
    // - OOS-10K: stock 0
    // - DNU-10K: stock 9999, very cheap (MUST BE SKIPPED because status=do-not-use!)
    // - GOOD-10K: stock 500, $0.02
    // - EOL-10K: stock 500, lifecycle "eol", $0.01
    // - FRESH-10K: stock 500, lifecycle "active", $0.03
    const catalogue = {
      "OOS-10K": [{mpn: "OOS-10K", manufacturer: "Alpha", lifecycle: "active",
        offers: [{supplier: "Mock", sku: "M-OOS", stock: 0, moq: 1, mult: 1, currency: "USD", lifecycle: "active", priceBreaks: [{qty: 1, price: 0.01}]}]}],
      "DNU-10K": [{mpn: "DNU-10K", manufacturer: "Beta", lifecycle: "active",
        offers: [{supplier: "Mock", sku: "M-DNU", stock: 9999, moq: 1, mult: 1, currency: "USD", lifecycle: "active", priceBreaks: [{qty: 1, price: 0.001}]}]}],
      "GOOD-10K": [{mpn: "GOOD-10K", manufacturer: "Gamma", lifecycle: "active",
        offers: [{supplier: "Mock", sku: "M-GOOD", stock: 500, moq: 1, mult: 1, currency: "USD", lifecycle: "active", priceBreaks: [{qty: 1, price: 0.02}]}]}],
      "EOL-10K": [{mpn: "EOL-10K", manufacturer: "Delta", lifecycle: "eol",
        offers: [{supplier: "Mock", sku: "M-EOL", stock: 500, moq: 1, mult: 1, currency: "USD", lifecycle: "eol", priceBreaks: [{qty: 1, price: 0.01}]}]}],
      "FRESH-10K": [{mpn: "FRESH-10K", manufacturer: "Epsilon", lifecycle: "active",
        offers: [{supplier: "Mock", sku: "M-FRESH", stock: 500, moq: 1, mult: 1, currency: "USD", lifecycle: "active", priceBreaks: [{qty: 1, price: 0.03}]}]}]
    };
    const queried = [];
    const provider = {
      id: "mock-choices",
      def: {
        id: "mock-choices", name: "Mock", network: false, interval: 0,
        configured: () => true,
        async search(q) {
          queried.push(q.mpn || q.lcsc || q.text);
          return q.mpn ? (catalogue[q.mpn] || []) : [];
        }
      },
      ctx: {settings: {}}
    };

    O.clearCache();
    const priced = await O.price(an.lines, {providers: [provider], interval: 0, session: null});
    assert.ok(!queried.includes("DNU-10K"), "do-not-use choice must not be queried");

    const costed = O.cost(an.lines, priced, {boards: 10});
    const r1Cost = costed.rows.find(l => l.refs.includes("R1"));
    const r2Cost = costed.rows.find(l => l.refs.includes("R2"));
    assert.ok(r1Cost && r1Cost.chosen?.mpn === "GOOD-10K", "R1 falls back past OOS #1 and DNU #2 to rank #3 GOOD-10K");
    assert.equal(r1Cost.chosen.choiceRank, 3);
    assert.ok(r2Cost && r2Cost.chosen?.mpn === "FRESH-10K", "R2 falls back past EOL #1 to rank #2 FRESH-10K");
    assert.equal(r2Cost.chosen.choiceRank, 2);
  }

  console.log("part-choices: ok");
}

main().catch(err => { console.error(err); process.exit(1); });
