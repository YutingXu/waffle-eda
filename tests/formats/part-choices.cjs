"use strict";
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");

for (const m of [
  "base64", "uuid-v7", "model", "format-2-codec", "format-2-units", "format-2-values",
  "format-2-model", "parts", "zip", "variants", "part-choices", "bom", "bom-optimiser"
]) require(appFile(m + ".js"));

const A = Waffle, PC = WafflePartChoices, B = WaffleBOM, O = WaffleBOMOptimiser, M = WaffleFormat2Model, V = WaffleVariants;
const ch = (mpn, manufacturer, status = "alternate", extra) => ({mpn, manufacturer, status, ...extra});
const paramsOf = o => ["Manufacturer Part Number", "Manufacturer", "Supplier", "Supplier Part Number"].map(k => o.parameters[k]);
const sample = () => {
  const proj = WaffleParts.example(), [sch] = proj.documents, byRef = r => sch.items.find(i => i.ref === r);
  const r1 = byRef("R1"), rDef = proj.library.find(d => d.id === r1.def);
  return {proj, sch, r1, rDef, byRef};
};
const offer = (mpn, manufacturer, stock, price, lifecycle = "active") => [{
  mpn, manufacturer, lifecycle,
  offers: [{supplier: "Mock", sku: "M-" + mpn, stock, moq: 1, mult: 1, currency: "USD", lifecycle, priceBreaks: [{qty: 1, price}]}]
}];

async function main() {
  // 1. WafflePartChoices validation, CRUD, ranking, primary sync & resolve precedence.
  {
    assert.deepEqual(PC.validate([]), []);
    for (const [bad, re] of [
      ["bad", /list/i],
      [[{mpn: ""}], /manufacturer part number/i],
      [[{mpn: "RC0603FR-0710KL", status: "bogus"}], /invalid status/i],
      [[{mpn: "A", extra: 1}], /unsupported field/i],
      [[{mpn: "RC-10K", manufacturer: "Yageo"}, {mpn: "RC10K", manufacturer: "yageo"}], /duplicate/i],
      [Array.from({length: 51}, (_, i) => ({mpn: "M" + i})), /at most 50/i]
    ]) assert.throws(() => PC.validate(bad), re);

    const def = {id: "d-res", name: "R_0603", parameters: {}};
    PC.add(def, ch("RC0603FR-0710KL", "Yageo", "preferred", {id: "pc-1", supplier: "Mouser", supplierPn: "603-RC0603FR-0710KL"}));
    PC.add(def, ch("ERJ-3EKF1002V", "Panasonic", "approved", {id: "pc-2", supplier: "DigiKey", supplierPn: "P10.0KHCT-ND", note: "Second source"}));
    PC.add(def, ch("CRCW060310K0FKEA", "Vishay", "do-not-use", {id: "pc-3"}));
    assert.deepEqual(def.partChoices.map(c => c.rank), [1, 2, 3]);
    assert.deepEqual(paramsOf(def), ["RC0603FR-0710KL", "Yageo", "Mouser", "603-RC0603FR-0710KL"]);

    // Promote by string ID & verify primary parameters follow.
    PC.promote(def, "pc-2");
    assert.equal(def.partChoices[0].mpn, "ERJ-3EKF1002V");
    assert.deepEqual(paramsOf(def), ["ERJ-3EKF1002V", "Panasonic", "DigiKey", "P10.0KHCT-ND"]);

    // Move down, check usable/formatters, remove by index & by string ID down to empty.
    PC.move(def, 0, 1);
    assert.deepEqual(def.partChoices.map(c => [c.mpn, c.rank]), [["RC0603FR-0710KL", 1], ["ERJ-3EKF1002V", 2], ["CRCW060310K0FKEA", 3]]);
    assert.deepEqual(PC.usable(def.partChoices).map(c => c.mpn), ["RC0603FR-0710KL", "ERJ-3EKF1002V"]);
    assert.ok(PC.formatSummary(def.partChoices).includes("RC0603FR-0710KL"));
    assert.equal(PC.formatAlternates(def.partChoices), "ERJ-3EKF1002V (Panasonic)");

    PC.remove(def, 0);
    assert.equal(def.partChoices[0].mpn, "ERJ-3EKF1002V");
    assert.equal(def.parameters["Manufacturer Part Number"], "ERJ-3EKF1002V");

    // syncPrimaryParams({existingOnly: true}) updates existing keys without inventing new ones,
    // and promoting a choice without supplier deletes stale Supplier / Supplier Part Number.
    const tgt = {parameters: {MPN: "OLD", Supplier: "DigiKey", "Supplier Part Number": "OLD-SKU"}};
    assert.equal(PC.syncPrimaryParams(tgt, [ch("NEW", "Mfr", "preferred")], {existingOnly: true}), true);
    assert.deepEqual(tgt.parameters, {MPN: "NEW"});

    // Resolve precedence: item override > def.partChoices > derived from params + def.related.
    const itemOv = {id: "i-r1", kind: "part", ref: "R1", def: def.id, partChoices: [ch("RT0603FRE0710KL", "Yageo", "preferred", {id: "pc-i1", rank: 1})]};
    assert.deepEqual(PC.resolve(itemOv, def).map(c => c.mpn), ["RT0603FRE0710KL"]);
    assert.deepEqual(PC.resolve({id: "i-r2", kind: "part", ref: "R2", def: def.id}, def).map(c => c.mpn), ["ERJ-3EKF1002V", "CRCW060310K0FKEA"]);
    PC.remove(def, "pc-2");
    PC.remove(def, "pc-3");
    assert.equal("partChoices" in def, false, "removing last choice deletes partChoices");

    const derivedDef = {
      id: "d-rel", name: "R_REL", parameters: {"Manufacturer Part Number": "BASE-10K", Manufacturer: "Yageo"},
      related: [{kind: "alternate", mpn: "MCR03EZPFX1002", manufacturer: "ROHM", note: "Pin-compatible"}]
    };
    const derived = PC.resolve({id: "i-r3", kind: "part", ref: "R3", def: derivedDef.id}, derivedDef);
    assert.deepEqual(derived.map(c => [c.mpn, c.rank, c.derived]), [["BASE-10K", 1, true], ["MCR03EZPFX1002", 2, true]]);
    // Regression: PC.set() strips derived:true before validate().
    const saved = PC.set(derivedDef, [...derived, ch("THIRD-10K", "Vishay", "backup")]);
    assert.ok(saved.every(c => !("derived" in c)));
    assert.deepEqual(derivedDef.partChoices.map(c => c.mpn), ["BASE-10K", "MCR03EZPFX1002", "THIRD-10K"]);
  }

  // 2. Model validation & Format-2 round-trip persistence.
  {
    const {proj, sch, r1, rDef} = sample();
    PC.set(rDef, [
      ch("RC0603FR-0710KL", "Yageo", "preferred", {id: "pc-d1", supplier: "LCSC", supplierPn: "C25804", rank: 1}),
      ch("ERJ-3EKF1002V", "Panasonic", "approved", {id: "pc-d2", supplier: "LCSC", supplierPn: "C100201", rank: 2})
    ], {syncPrimary: true});
    PC.set(r1, [
      ch("RT0603FRE0710KL", "Yageo", "preferred", {id: "pc-r1", rank: 1, note: "Thin film override"}),
      ch("RC0603FR-0710KL", "Yageo", "alternate", {id: "pc-r2", rank: 2})
    ], {syncPrimary: true});
    assert.equal(A.validate(proj), proj);

    for (const mutate of [
      p => { p.library.find(d => d.id === rDef.id).partChoices = [{mpn: ""}]; },
      p => { p.documents[0].items.find(i => i.ref === "R1").partChoices = [{mpn: "ABC", status: "nope"}]; }
    ]) {
      const bad = A.clone(proj);
      mutate(bad);
      assert.throws(() => A.validate(bad), /Invalid Waffle editor model/);
    }

    const rtDef = M.library(M.createLibrary(rDef, {}), {});
    const rtR1 = M.document(M.createDocument(sch, {}), {}).items.find(i => i.ref === "R1");
    assert.deepEqual(rtDef.partChoices.map(c => [c.mpn, c.rank, c.status, c.supplierPn]),
      [["RC0603FR-0710KL", 1, "preferred", "C25804"], ["ERJ-3EKF1002V", 2, "approved", "C100201"]]);
    assert.deepEqual(rtR1.partChoices.map(c => [c.mpn, c.rank, c.note]),
      [["RT0603FRE0710KL", 1, "Thin film override"], ["RC0603FR-0710KL", 2, undefined]]);
  }

  // 3. BOM collection, precedence (variant > item.partChoices > stale def.parameters), columns & CSV.
  {
    const {proj, r1, rDef} = sample();
    r1.parameters = {};
    rDef.parameters = {"Manufacturer Part Number": "STALE-DEF-MPN", Manufacturer: "StaleCo"};
    PC.set(r1, [
      ch("RC0603FR-0710KL", "Yageo", "preferred", {id: "pc-1", supplier: "LCSC", supplierPn: "C25804", rank: 1}),
      ch("ERJ-3EKF1002V", "Panasonic", "alternate", {id: "pc-2", supplier: "DigiKey", supplierPn: "P10KHCT-ND", rank: 2}),
      ch("CRCW060310K0FKEA", "Vishay", "do-not-use", {id: "pc-3", rank: 3})
    ], {syncPrimary: false});

    const entry = B.collect(proj, {source: "schematic"}).parts.find(p => p.ref === "R1");
    assert.deepEqual([entry.mpn, entry.manufacturer, entry.supplier, entry.supplierPn, entry.partChoices.length],
      ["RC0603FR-0710KL", "Yageo", "LCSC", "C25804", 3]);

    const rep = B.report(proj, {source: "schematic", columns: ["designator", "comment", "mpn", "partChoices", "alternates"]});
    const row = rep.rows.find(r => r[0].includes("R1"));
    assert.equal(row[2], "RC0603FR-0710KL");
    assert.ok(row[3].includes("#1 RC0603FR-0710KL") && row[3].includes("#2 ERJ-3EKF1002V"));
    assert.equal(row[4], "ERJ-3EKF1002V (Panasonic)");
    const csv = B.csv(rep);
    assert.ok(csv.includes("Part Choices") && csv.includes("Alternates") && csv.includes("ERJ-3EKF1002V"));

    // Active variant MPN override still takes precedence over item.partChoices.
    const v = V.create(proj, {name: "AltMpn"});
    V.setParts(proj, v.id, [V.keyOf(r1)], {params: {"Manufacturer Part Number": "VARIANT-MPN"}});
    V.setActive(proj, v.id);
    assert.equal(B.collect(proj, {source: "schematic"}).parts.find(p => p.ref === "R1").mpn, "VARIANT-MPN");
  }

  // 4. BOM Optimiser: choices-dnu check + ranked choice fallback during pricing & cost.
  {
    const {proj, r1, byRef} = sample();
    const r2 = byRef("R2"), c1 = byRef("C1");
    PC.set(r1, [ch("OOS-10K", "Alpha", "preferred"), ch("DNU-10K", "Beta", "do-not-use"), ch("GOOD-10K", "Gamma", "alternate")], {syncPrimary: true});
    PC.set(r2, [ch("EOL-10K", "Delta", "preferred"), ch("FRESH-10K", "Epsilon", "approved")], {syncPrimary: true});
    PC.set(c1, [ch("BAD-CAP", "Zeta", "do-not-use")], {syncPrimary: false});
    c1.parameters = {};

    const an = O.analyse(proj, {source: "schematic"});
    const dnuCheck = an.checks.find(c => c.id === "choices-dnu");
    assert.ok(dnuCheck && dnuCheck.items.some(it => it.refs.includes("C1")));
    assert.equal(O.optimisedLines(an, []).find(r => r.refs.includes("R1"))?.partChoices.length, 3);

    const catalogue = {
      "OOS-10K": offer("OOS-10K", "Alpha", 0, 0.01),
      "DNU-10K": offer("DNU-10K", "Beta", 9999, 0.001),
      "GOOD-10K": offer("GOOD-10K", "Gamma", 500, 0.02),
      "EOL-10K": offer("EOL-10K", "Delta", 500, 0.01, "eol"),
      "FRESH-10K": offer("FRESH-10K", "Epsilon", 500, 0.03)
    };
    const queried = [];
    const provider = {
      id: "mock-choices", ctx: {settings: {}},
      def: {id: "mock-choices", name: "Mock", network: false, interval: 0, configured: () => true,
        async search(q) { queried.push(q.mpn || q.lcsc || q.text); return q.mpn ? (catalogue[q.mpn] || []) : []; }}
    };
    O.clearCache();
    const priced = await O.price(an.lines, {providers: [provider], interval: 0, session: null});
    assert.ok(!queried.includes("DNU-10K"), "do-not-use choice must not be queried");

    const costed = O.cost(an.lines, priced, {boards: 10});
    const r1Cost = costed.rows.find(l => l.refs.includes("R1"));
    const r2Cost = costed.rows.find(l => l.refs.includes("R2"));
    assert.deepEqual([r1Cost.chosen?.mpn, r1Cost.chosen?.choiceRank, r1Cost.flags.includes("alternate-rank")], ["GOOD-10K", 3, true]);
    assert.deepEqual([r2Cost.chosen?.mpn, r2Cost.chosen?.choiceRank, r2Cost.flags.includes("alternate-rank")], ["FRESH-10K", 2, true]);
  }

  // 5. renderEditor: respects container.ownerDocument standalone (no WaffleNavCommon) & deduplicates relatedAlternates.
  {
    let createdInDoc = 0;
    const mkNode = tag => ({
      tag, children: [], attrs: {}, className: "", textContent: "", value: "", type: "",
      classList: {add() {}},
      setAttribute(k, v) { this.attrs[k] = v; },
      append(...xs) { this.children.push(...xs); },
      replaceChildren(...xs) { this.children = [...xs]; }
    });
    const fakeDoc = {createElement(tag) { createdInDoc++; return mkNode(tag); }};
    const container = Object.assign(mkNode("div"), {ownerDocument: fakeDoc});
    const prevKit = globalThis.WaffleUIKit, prevNav = globalThis.WaffleNavCommon;
    let saved = null;
    globalThis.WaffleNavCommon = undefined;
    globalThis.WaffleUIKit = {
      badge: t => mkNode("span"), count: t => mkNode("span"),
      iconButton: () => mkNode("button"),
      button: (label, opts) => Object.assign(mkNode("button"), {textContent: label, _run: opts?.run})
    };
    try {
      const wrap = PC.renderEditor(container, {
        choices: [ch("BASE-10K", "Yageo", "preferred", {id: "pc-1", rank: 1})],
        relatedAlternates: [
          {kind: "alternate", mpn: "RC-10K", manufacturer: "Yageo"},
          {kind: "alternate", mpn: "RC10K", manufacturer: "Yageo"},
          {kind: "alternate", mpn: "BASE10K", manufacturer: "Yageo"}
        ],
        onSave: next => { saved = next; }
      });
      assert.ok(createdInDoc > 0, "uses container.ownerDocument without WaffleNavCommon");
      const importBtn = wrap.children.find(c => c.textContent.startsWith("Import "));
      assert.equal(importBtn.textContent, "Import 1 from related components");
      importBtn._run();
      assert.deepEqual(PC.validate(saved).map(c => c.mpn), ["BASE-10K", "RC-10K"]);
    } finally { globalThis.WaffleUIKit = prevKit; globalThis.WaffleNavCommon = prevNav; }
  }

  console.log("part-choices: ok");
}

main().catch(err => { console.error(err); process.exit(1); });
