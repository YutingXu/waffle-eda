"use strict";
// Unified assembly findings through WaffleFindings + WaffleWaivers + WaffleERC + WaffleProjectRules:
//   1. Every check kind in WaffleAssemblyFindings.CHECKS: adaptation, places validity, waive/stale, final refusal.
//   2. Exact parity across report, WaffleAssemblyFindings.evaluate, WaffleChecks.headless("check"),
//      WaffleChecks.problemReport, WaffleAssemblyHeadless (assembly_report(findings)), worker (given + compute),
//      and WaffleAssemblyRelease.gate (including variants, fatal clearance, 0-pose vs partial-pose, child-unreleased).
//   3. One supply rule (W1): direct clashes, VBUS [5, 20] V range, flat-cable gating, transitive joined-net clashes,
//      and crossed-supply quiet on strapping pins / compatible supplies vs firing on reversed/swapped connectors.
//   4. Nested module ERC matrix & clearance rules (deepest owning product, severity preservation, "off").
//   5. All 6 child-board waiver regressions (boards-collide, contact-apart, contact-open, contact-twice,
//      cable-wiring, child-obsolete) plus folded module waivers (subset, 5th copy, symmetric delete, v.carried).
//   6. Release gate: draft waivers applied before freeze() and designHash (Store.matchesDesign === true),
//      already-released revision writes waivers only to record.waivers, Base clearance when Base omitted from build,
//      and >50 blocking findings expose every key without truncation.
// Runs under Node and scripts/test-jsc.sh.
const assert = require("node:assert/strict");
const D = require("../support/assembly-demo.cjs");
const C = require("../support/cable-demo.cjs");
const N = require("../support/nested-demo.cjs");
const reader = require("../support/assembly-reader.cjs");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["step-export", "flex-fold", "step-import", "pcb-draw", "pcb-edit", "mcad-xml", "mcad", "collision-3d", "mcad-step",
  "assembly-fit", "assembly-cable-sheet", "assembly-build", "assembly-release", "assembly-jobs", "drc-findings", "checks"]) require(appFile(m + ".js"));
require("../../mcp/assembly.js");

const A = globalThis.Waffle, S = globalThis.WaffleAssembly, Fit = globalThis.WaffleAssemblyFit, X = globalThis.WaffleAssemblyRelease;
const F = globalThis.WaffleFindings, W = globalThis.WaffleWaivers, AF = globalThis.WaffleAssemblyFindings, Chk = globalThis.WaffleChecks;
const ERC = globalThis.WaffleERC, Net = globalThis.WaffleNetIntent, Rules = globalThis.WaffleProjectRules, Store = globalThis.WaffleRevisionStore;
const R = globalThis.WaffleRevisions, V = globalThis.WaffleVariants, J = globalThis.WaffleAssemblyJobs, AH = globalThis.WaffleAssemblyHeadless;
const uuid = globalThis.WaffleUUID.next, {boardOf, idOf, faceOf, load} = D;
const copy = v => JSON.parse(JSON.stringify(v));
const rect = (w, h) => [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]];
const block = (name, w, h, z1, z0 = 0) => {
  const def = D.component(name, ["1"]);
  def.footprint.bodies3d = [{type: "extruded", side: "Top", ownerSide: "Top", minZ: z0, maxZ: z1, sourceRecord: "body", rings: [rect(w, h)]}];
  return def;
};
const DATE = "2026-12-27T12:00:00Z";
const envOf = (project, children) => ({project: () => project, mutable: () => project, touched() {}, children});

// ------------------------------------------------------------------ 1. Every check kind in CHECKS
{
  const FINAL = new Set(["row-unreadable", "child-unavailable", "variant-choice", "cable-unknown", "child-unreleased"]);
  const demo = D.build({harness: false}), p = copy(demo.product);
  const srcId = Object.keys(p).find(k => k.startsWith("assembly.") && p[k].type === "source").slice("assembly.".length);
  const instA = demo.instances.host, instB = demo.instances.cards[0], mateId = demo.mates[0];
  const varId = V.create(p, {name: "Same"}).id;
  const cableId = uuid(), runId = uuid();
  p["assembly." + cableId] = {format: S.ROW, type: "cable", name: "C1", kind: "ribbon", ways: 4, pitch: 1.27, supply: "parts", ends: [{id: "e1", face: "front", stripe: "first", along: 0}, {id: "e2", face: "front", stripe: "first", along: 50}]};
  p["assembly." + runId] = {format: S.ROW, type: "run", name: "W1", cable: cableId, plugs: [{id: "e1", on: [instA, "f1"]}, {id: "e2", on: [instB, "f2"]}]};

  const samples = {
    "row-unreadable": {kind: "row-unreadable", severity: "Error", key: '["row-unreadable","x"]', text: "Bad row."},
    "child-unavailable": {kind: "child-unavailable", severity: "Error", key: '["child-unavailable","' + srcId + '"]', text: "Missing child."},
    "variant-choice": {kind: "variant-choice", severity: "Error", key: '["variant-choice","' + instA + '"]', text: "Bad choice."},
    "cable-unknown": {kind: "cable-unknown", severity: "Error", key: '["cable-unknown","' + runId + '"]', text: "Unknown cable."},
    "child-unreleased": {kind: "child-unreleased", severity: "Hint", key: '["child-unreleased","' + srcId + '"]', text: "Working child."},
    "child-obsolete": {kind: "child-obsolete", severity: "Hint", key: '["child-obsolete","' + srcId + '"]', text: "Obsolete.", meta: {source: srcId, root: "r1"}},
    "contact-missing": {kind: "contact-missing", severity: "Error", key: '["contact-missing","' + mateId + '","c1"]', text: "Missing.", ends: [{instance: instA, contact: "c1"}], meta: {mate: mateId, surviving: [{instance: instA, contact: "c1"}]}},
    "contact-open": {kind: "contact-open", severity: "Error", reason: "unfitted", key: '["contact-open","' + mateId + '","c1"]', text: "Open.", ends: [{instance: instA, contact: "c1", net: "N", fitted: false}], meta: {mate: mateId}},
    "contact-twice": {kind: "contact-twice", severity: "Error", key: '["contact-twice","' + instA + '","c1"]', text: "Twice.", ends: [{instance: instA, contact: "c1"}], meta: {rows: [mateId], participants: [[mateId, instB, "c2"]]}},
    "role-mismatch": {kind: "role-mismatch", severity: "Error", key: '["role-mismatch","' + mateId + '","c1"]', text: "Role.", ends: [{instance: instA, contact: "c1", role: "power"}, {instance: instB, contact: "c2", role: "signal"}], meta: {mate: mateId}},
    "contact-apart": {kind: "contact-apart", severity: "Error", reason: "beside", values: [1.5, 2], key: '["contact-apart","' + mateId + '","c1"]', text: "Apart.", ends: [{instance: instA, contact: "c1"}, {instance: instB, contact: "c2"}], meta: {mate: mateId}},
    "end-free": {kind: "end-free", severity: "Warning", key: '["end-free","' + instA + '","' + instB + '"]', text: "Free.", ends: [{instance: instA, contact: "c1"}], meta: {instance: instA, missingPath: instB}},
    "nets-joined": {kind: "nets-joined", severity: "Warning", values: ["A", "B"], key: '["nets-joined","' + instA + '","A","B"]', text: "Joined.", ends: [{instance: instA, contact: "c1"}], meta: {instance: instA}},
    "board-apart": {kind: "board-apart", severity: "Warning", key: '["board-apart","' + instA + '"]', text: "Apart.", ends: [{instance: instA}], meta: {group: [instA]}},
    "cable-loose": {kind: "cable-loose", severity: "Warning", key: '["cable-loose","' + runId + '"]', text: "Loose.", meta: {path: runId, because: "removed"}},
    "two-designs": {kind: "two-designs", severity: "Warning", key: '["two-designs","p1"]', text: "Two designs.", meta: {splitPlaces: [{path: instA, source: srcId, root: "r1", letter: "A"}]}},
    "source-unused": {kind: "source-unused", severity: "Hint", key: '["source-unused","' + srcId + '"]', text: "Unused.", meta: {rowId: srcId, root: "r1"}},
    "child-newer": {kind: "child-newer", severity: "Hint", key: '["child-newer","' + srcId + '"]', text: "Newer.", meta: {source: srcId, root: "r1"}},
    "two-revisions": {kind: "two-revisions", severity: "Hint", key: '["two-revisions","p1"]', text: "Two revs.", meta: {splitPlaces: [{path: instA, source: srcId, root: "r1", letter: "A"}]}},
    "variant-left": {kind: "variant-left", severity: "Hint", key: '["variant-left","' + instA + '"]', text: "Left.", meta: {strays: [{id: instA, missing: "v0"}]}},
    "variant-same": {kind: "variant-same", severity: "Hint", key: '["variant-same","' + varId + '"]', text: "Same.", meta: {variantId: varId}},
    "cable-unused": {kind: "cable-unused", severity: "Hint", key: '["cable-unused","' + cableId + '"]', text: "Unused.", meta: {rowId: cableId}},
    "cable-plug": {kind: "cable-plug", severity: "Warning", reason: "close", key: '["cable-plug","' + cableId + '"]', text: "Close.", meta: {cable: cableId}},
    "cable-wiring": {kind: "cable-wiring", severity: "Error", reason: "names", values: [1], key: '["cable-wiring","' + runId + '"]', text: "Wrong.", ends: [{instance: instA, contact: "1"}], meta: {run: runId, instances: [instA, instB], wrongPairs: [[1, "+5V", "GND"]]}},
    "cable-changed": {kind: "cable-changed", severity: "Warning", reason: "net", values: [1], key: '["cable-changed","' + runId + '"]', text: "Changed.", meta: {run: runId, instances: [instA]}},
    "cable-unjudged": {kind: "cable-unjudged", severity: "Warning", key: '["cable-unjudged","' + runId + '"]', text: "Unjudged.", meta: {run: runId, instances: [instA]}},
    "cable-route": {kind: "cable-route", severity: "Hint", reason: "folds", values: [2], key: '["cable-route","' + runId + '"]', text: "Folds.", meta: {run: runId, instances: [instA]}},
    "cable-length": {kind: "cable-length", severity: "Error", reason: "short", values: [80, 100], key: '["cable-length","' + runId + '"]', text: "Short.", meta: {run: runId, instances: [instA]}},
    supply: {kind: "supply", severity: "Error", reason: "clash", key: '["supply","' + mateId + '"]', text: "Supply.", ends: [{instance: instA, contact: "c1", net: "+5V"}, {instance: instB, contact: "c2", net: "GND"}], meta: {mate: mateId}},
    "pin-conflict": {kind: "pin-conflict", severity: "Error", key: '["pin-conflict","' + instA + '","o1","1"]', text: "Pin clash.", ends: [{instance: instA, object: "o1", ref: "U1", terminal: "1", type: "Output", net: "N"}, {instance: instB, object: "o2", ref: "U2", terminal: "1", type: "Output", net: "N"}]},
    "boards-collide": {kind: "boards-collide", severity: "Error", depth: 0.4, values: [0.4], key: '["boards-collide","' + instA + '","' + instB + '"]', text: "Collide.", ends: [{instance: instA, part: "board"}, {instance: instB, part: "board"}], meta: {bodies: [["r1", [0, 0, 0, 1, 1, 1]], ["r2", [0, 0, 0, 1, 1, 1]]]}},
    "boards-close": {kind: "boards-close", severity: "Warning", distance: 0.4, gap: 1, values: [0.4, 1], key: '["boards-close","' + instA + '","' + instB + '"]', text: "Close.", ends: [{instance: instA, part: "board"}, {instance: instB, part: "board"}]},
    "pose-unresolved": {kind: "pose-unresolved", severity: "Warning", reason: "circle", key: '["pose-unresolved","' + instA + '"]', text: "Circle.", ends: [{instance: instA}], meta: {instances: [instA, instB]}},
    "mounting-hole": {kind: "mounting-hole", severity: "Hint", key: '["mounting-hole","' + instA + '","' + instB + '"]', text: "2 of 4 mounting holes do not line up.", ends: [{instance: instA}, {instance: instB}], meta: {instances: [instA, instB], unmatched: 2, total: 4, holes: [[instA, "H1", 5, 5]]}},
    "fit-unchecked": {kind: "fit-unchecked", severity: "Hint", reason: "size", key: '["fit-unchecked","' + srcId + '","size"]', text: "Size.", meta: {source: srcId, root: "r1", refs: ["X1"]}}
  };
  assert.deepEqual(Object.keys(samples).sort(), AF.CHECKS.map(c => c.kind).sort(), "every check in CHECKS has a test case");
  for (const spec of AF.CHECKS) {
    const v = AF.finding(samples[spec.kind]);
    assert.ok(v && v.check === spec.id && v.domain === "assembly", spec.id);
    const work = copy(p);
    if (FINAL.has(spec.kind)) {
      assert.equal(v.final, true, spec.id + " is final");
      assert.throws(() => W.waive(work, v, {note: "reason"}), /cannot be waived/, spec.id + " refused by waive()");
      continue;
    }
    assert.ok(v.places?.length > 0, spec.id + " has explicit places");
    for (const pl of v.places) assert.equal(W.placed(work, pl), true, spec.id + " place valid: " + JSON.stringify(pl));
    assert.throws(() => W.waive(work, v, {note: "  "}), /reason/, spec.id + " requires non-empty note");
    const rec = W.waive(work, v, {note: "Accepted for " + spec.kind});
    assert.deepEqual(rec.objects, [], spec.id + " 0.8.9 compat: objects=[]");
    const m = W.match(work, [v]);
    assert.equal(m.waived.length, 1, spec.id + " holds immediately");
    assert.equal(m.stale.length, 0, spec.id + " not born stale");
    // Deleting the first owning row/variant turns the waiver stale.
    const gone = copy(work), first = v.places[0];
    const rowId = first.path ? first.path.split("/")[0] : first.id;
    if (gone["assembly." + rowId]) delete gone["assembly." + rowId];
    else gone.variants = (gone.variants || []).filter(x => x.id !== rowId);
    assert.equal(W.match(gone, [v]).states.get(rec.id), "stale", spec.id + " stale after deleting owning anchor");
  }
  // Fit-unchecked non-finding reasons (position/contact/model/cable) are dropped by finding().
  for (const reason of ["position", "contact", "model", "cable"]) assert.equal(AF.finding({kind: "fit-unchecked", reason, key: '["fit-unchecked","x"]'}), null);
}

// ------------------------------------------------------------------ 2. Supply rule (W1)
{
  // Supply clash/alike/compatibleSupply & VBUS [5, 20] V nominal range (owned by WaffleERC)
  assert.equal(ERC.clash("+5V", "GND"), true);
  assert.equal(ERC.clash("+5V", "+3V3"), true);
  assert.equal(ERC.clash("-12V", "+12V"), true);
  assert.equal(ERC.clash("VBUS", "+3V3"), true);
  assert.equal(ERC.clash("VBUS", "+1V8"), true);
  assert.equal(ERC.clash("VBUS", "+5V"), false);
  assert.equal(ERC.clash("VBUS", "VSYS"), false);
  assert.equal(ERC.compatibleSupply("GND", "AGND"), true);
  assert.equal(ERC.compatibleSupply("GND", "DGND"), true);
  assert.equal(ERC.compatibleSupply("GND", "SHIELD"), true);
  assert.equal(ERC.compatibleSupply("+3V3", "3V3"), true);
  assert.equal(ERC.compatibleSupply("+3V3", "VDD"), true);
  assert.equal(ERC.compatibleSupply("+5V", "5V_SW"), true);

  // Crossed-supply: quiet on strapping pins & compatible supplies; fires Warning on reversed Qwiic / swapped 2-GND connector
  assert.equal(ERC.supplies("GND", "PRSNT_N", [["GND", "PRSNT_N"], ["+3V3", "+3V3"], ["GND", "GND"]]), null);
  assert.equal(ERC.supplies("GND", "ADDR0", [["GND", "ADDR0"], ["+3V3", "+3V3"], ["GND", "GND"]]), null);
  assert.equal(ERC.supplies("+3V3", "EN", [["+3V3", "EN"], ["+3V3", "+3V3"], ["GND", "GND"]]), null);
  assert.equal(ERC.supplies("GND", "AGND", [["GND", "AGND"], ["+3V3", "3V3"]]), null);
  assert.equal(ERC.supplies("GND", "SHIELD", [["GND", "SHIELD"], ["+5V", "5V_SW"]]), null);
  // Reversed Qwiic: GND meets SCL, +3V3 meets SDA, SDA meets +3V3, SCL meets GND
  const qwiic = [["GND", "SCL"], ["+3V3", "SDA"], ["SDA", "+3V3"], ["SCL", "GND"]];
  assert.equal(ERC.supplies("GND", "SCL", qwiic)?.kind, "crossed");
  assert.equal(ERC.supplies("+3V3", "SDA", qwiic)?.kind, "crossed");
  // Swapped 2-GND connector: A has [GND, GND, +3V3, SDA], B has [GND, SDA, +3V3, GND] -> B's 2nd GND is unpaired!
  const twoGnd = [["GND", "GND"], ["GND", "SDA"], ["+3V3", "+3V3"], ["SDA", "GND"]];
  assert.equal(ERC.supplies("GND", "SDA", twoGnd)?.kind, "crossed");

  // Direct mate clash, flat-cable gating (no doubling when state === "wrong"), and transitive joined-net clash
  const boardWith = (name, nets) => {
    const p = D.project(name, nets.map((n, k) => D.land(String(k + 1), 5 + k * 3, 10, n)), [], 40);
    D.publish(p, "J1", nets.map((_, k) => D.contact("P" + (k + 1), "", boardOf(p).items[k].id)));
    return p;
  };
  const b5 = boardWith("B5", ["+5V", "GND", "SDA", "SCL"]), b3 = boardWith("B3", ["+3V3", "GND", "SDA", "SCL"]);
  const bVbus = boardWith("BVbus", ["VBUS", "GND", "SDA", "SCL"]), bQwiicRev = boardWith("BQRev", ["SCL", "SDA", "+5V", "GND"]);
  const linkDirect = (a, b) => {
    const prod = A.project("Direct");
    S.edit(prod, {op: "add_board", name: "A", project: D.about(a), pcb: boardOf(a).id, revision: "working", variant: null});
    S.edit(prod, {op: "add_board", name: "B", project: D.about(b), pcb: boardOf(b).id, revision: "working", variant: null});
    const [ia, ib] = [idOf(prod, "instance", "A"), idOf(prod, "instance", "B")], [fa, fb] = [faceOf(a, "J1"), faceOf(b, "J1")];
    S.edit(prod, {op: "connect", name: "M1", from: [ia, fa.id], to: [ib, fb.id], pins: fa.contacts.map((c, k) => ({from: c.id, to: fb.contacts[k].id}))});
    return S.report(prod, load(prod, [a, b]));
  };
  assert.deepEqual(linkDirect(b5, b3).findings.filter(f => f.kind === "supply").map(f => [f.severity, f.reason]), [["Error", "clash"]]);
  assert.deepEqual(linkDirect(bVbus, b3).findings.filter(f => f.kind === "supply").map(f => [f.severity, f.reason]), [["Error", "clash"]]);
  assert.deepEqual(linkDirect(bVbus, b5).findings.filter(f => f.kind === "supply"), []);
  assert.deepEqual(linkDirect(b5, bQwiicRev).findings.filter(f => f.kind === "supply").map(f => [f.severity, f.reason]), [["Warning", "crossed"]]);

  // Transitive joined-net clash: CardA (+5V) -> Backplane (BUS_PIN1) -> CardB (GND)
  const cardA = boardWith("CardA", ["+5V"]), cardB = boardWith("CardB", ["GND"]);
  const bp = D.project("Backplane", [D.land("1", 5, 10, "BUS_PIN1"), D.land("2", 15, 10, "BUS_PIN1")], [], 40);
  D.publish(bp, "SlotA", [D.contact("P1", "", boardOf(bp).items[0].id)]);
  D.publish(bp, "SlotB", [D.contact("P1", "", boardOf(bp).items[1].id)]);
  const trans = A.project("Transitive"), owners = [cardA, cardB, bp];
  for (const [n, o] of [["CardA", cardA], ["CardB", cardB], ["Backplane", bp]])
    S.edit(trans, {op: "add_board", name: n, project: D.about(o), pcb: boardOf(o).id, revision: "working", variant: null});
  const [iCA, iCB, iBP] = ["CardA", "CardB", "Backplane"].map(n => idOf(trans, "instance", n));
  S.edit(trans, {op: "connect", name: "MA", from: [iCA, faceOf(cardA, "J1").id], to: [iBP, faceOf(bp, "SlotA").id], pins: [{from: faceOf(cardA, "J1").contacts[0].id, to: faceOf(bp, "SlotA").contacts[0].id}]});
  S.edit(trans, {op: "connect", name: "MB", from: [iCB, faceOf(cardB, "J1").id], to: [iBP, faceOf(bp, "SlotB").id], pins: [{from: faceOf(cardB, "J1").contacts[0].id, to: faceOf(bp, "SlotB").contacts[0].id}]});
  const trRep = S.report(trans, load(trans, owners));
  assert.deepEqual(trRep.findings.filter(f => f.kind === "supply").map(f => [f.severity, f.reason]), [["Error", "clash"]], "transitive +5V -> BUS_PIN1 -> GND clash caught");

  // Flat-cable gating: when cable-wiring is already "wrong", no duplicate supply finding is emitted
  const H = ["+5V", "GND", "SDA", "SCL", "TX", "RX", "IRQ", "CS", "EN", "RST"];
  const revCable = C.product({A: C.board("A", C.header(10), H), B: C.board("B", C.header(10), H)});
  revCable.cable("W1", {kind: "ribbon"}, [["A", {face: "front", stripe: "first", along: 0}], ["B", {face: "front", stripe: "last", along: 60}]]);
  const revRep = revCable.report();
  assert.equal(revRep.findings.filter(f => f.kind === "cable-wiring").length, 1);
  assert.equal(revRep.findings.filter(f => f.kind === "supply").length, 0, "no supply doubling on reversed flat cable");
}

// ------------------------------------------------------------------ 3. Nested module ERC matrix & clearance rules
{
  // Pin clash between two Output (2) pins inside a nested module, plus a passive Backplane published out.
  const outDef = D.component("Driver", ["1"], 2), pasDef = D.component("Pass", ["1"], 4);
  const bOut1 = D.project("Out1", [D.placed(outDef, "U1", 5, 5, {1: "SIG"})], [outDef], 20);
  const bOut2 = D.project("Out2", [D.placed(outDef, "U2", 5, 5, {1: "SIG"})], [outDef], 20);
  const bPass = D.project("Back", [D.placed(pasDef, "J1", 5, 5, {1: "SIG"})], [pasDef], 20);
  D.publish(bOut1, "J1", [D.contact("P1", "", boardOf(bOut1).items[0].id, "1")]);
  D.publish(bOut2, "J1", [D.contact("P1", "", boardOf(bOut2).items[0].id, "1")]);
  D.publish(bPass, "J1", [D.contact("P1", "", boardOf(bPass).items[0].id, "1")]);
  const [r1, r2, rp] = [bOut1, bOut2, bPass].map(b => D.release(b, "A"));

  const setOutOut = (proj, sev) => Rules.edit(proj, b => {
    let r = b.list.find(x => x.type === "ercPinMatrix");
    if (!r) b.list.push(r = {id: A.id(), type: "ercPinMatrix", name: "PinMatrix", enabled: true, priority: 1, scope: globalThis.WaffleDesignQueryRecord.selector("all"), where: "schematic", matrix: {}});
    r.matrix["2,2"] = sev;
  });
  const makeNested = (modLevel, parentLevel) => {
    const mod = A.project("Mod"), mOwners = [bOut1, bOut2];
    setOutOut(mod, modLevel);
    const i1 = N.install(mod, mOwners, "O1", bOut1, r1, {at: [0, 0, 0]});
    const i2 = N.install(mod, mOwners, "O2", bOut2, r2, {at: [0, 0, 3.6]}); // board thickness ~1.6 -> gap ~2.0 mm
    S.edit(mod, {op: "connect", name: "Short", from: [i1, faceOf(bOut1, "J1").id], to: [i2, faceOf(bOut2, "J1").id], pins: [{from: faceOf(bOut1, "J1").contacts[0].id, to: faceOf(bOut2, "J1").contacts[0].id}]});
    S.edit(mod, {op: "publish", name: "Out", on: [i1, faceOf(bOut1, "J1").id]}, load(mod, mOwners));
    const rMod = D.release(mod, "A");
    const top = A.project("Top"), allOwners = [bOut1, bOut2, bPass, mod];
    setOutOut(top, parentLevel);
    const im = N.install(top, allOwners, "M1", mod, rMod, {product: true, at: [0, 0, 0]});
    const ib = N.install(top, allOwners, "Back", bPass, rp, {at: [0, 0, 100]});
    S.edit(top, {op: "connect", name: "Bus", from: [im, faceOf(mod, "Out").id], to: [ib, faceOf(bPass, "J1").id], pins: [{from: faceOf(mod, "Out").contacts[0].id, to: faceOf(bPass, "J1").contacts[0].id}]}, load(top, allOwners));
    return {top, mod, owners: allOwners, children: load(top, allOwners)};
  };
  // Module=Error, Parent=No Report -> Error (deepest owning product wins & severity preserved through folded)
  const mErrPNone = makeNested("error", "off");
  assert.deepEqual(S.report(mErrPNone.top, mErrPNone.children).findings.filter(f => f.kind === "pin-conflict").map(f => f.severity), ["Error"]);
  // Module=Error, Parent=Warning -> Error
  const mErrPWarn = makeNested("error", "warning");
  assert.deepEqual(S.report(mErrPWarn.top, mErrPWarn.children).findings.filter(f => f.kind === "pin-conflict").map(f => f.severity), ["Error"]);
  // Module=No Report, Parent=Error -> quiet inside module (even when published out to passive Backplane!)
  const mNonePErr = makeNested("off", "error");
  assert.deepEqual(S.report(mNonePErr.top, mNonePErr.children).findings.filter(f => f.kind === "pin-conflict"), []);

  // Nested clearance: Module has 2.5 mm error, Parent has 1 mm warning -> inside module reports boards-close Error;
  // setting severity "off" suppresses boards-close while keeping boards-collide.
  const modC = A.project("ModC"), mcOwners = [bOut1, bOut2];
  S.edit(modC, {op: "set_clearance", gap: 2.5, severity: "error"});
  N.install(modC, mcOwners, "O1", bOut1, r1, {at: [0, 0, 0]});
  N.install(modC, mcOwners, "O2", bOut2, r2, {at: [0, 0, 3.6]}); // ~2.0 mm gap (< 2.5 mm, > 1.0 mm)
  const rModC = D.release(modC, "A");
  const topC = A.project("TopC"), cOwners = [bOut1, bOut2, modC];
  N.install(topC, cOwners, "M1", modC, rModC, {product: true, at: [0, 0, 0]});
  N.install(topC, cOwners, "Extra", bOut1, r1, {at: [0, 0, 50]});
  const fitC = Fit.clearance(topC, load(topC, cOwners));
  const closeC = fitC.findings.filter(f => f.kind === "boards-close");
  assert.ok(closeC.length >= 1);
  assert.ok(closeC.every(f => f.severity === "Error" && f.values[1] === 2.5), "module's 2.5 mm error rule governs internal pairs");

  const offP = A.project("OffP");
  S.edit(offP, {op: "set_clearance", gap: 5, severity: "off"});
  N.install(offP, [bOut1, bOut2], "A", bOut1, r1, {at: [0, 0, 0]});
  const ibOff = N.install(offP, [bOut1, bOut2], "B", bOut2, r2, {at: [0, 0, 3.6]});
  assert.equal(Fit.clearance(offP, load(offP, [bOut1, bOut2])).findings.filter(f => f.kind === "boards-close").length, 0, "off suppresses boards-close");
  S.edit(offP, {op: "place", instance: ibOff, pose: {datum: null, on: null, at: [0, 0, 0.5], turn: [0, 0, 0]}});
  assert.ok(Fit.clearance(offP, load(offP, [bOut1, bOut2])).findings.filter(f => f.kind === "boards-collide").length >= 1, "off still reports boards-collide");
}

// ------------------------------------------------------------------ 4. All 6 child-board waiver regressions
{
  // (a) boards-collide: deeper penetration or body/revision change invalidates waiver
  const pDef = block("Post", 4, 4, 5), b1 = D.project("B1", [D.placed(pDef, "H1", 10, 10, {1: "N"})], [pDef], 30), b2 = D.project("B2", [], [], 30);
  const col = A.project("Col"), cKids = () => load(col, [b1, b2]);
  N.install(col, [b1, b2], "A", b1, "working", {at: [0, 0, 0]});
  const iB = N.install(col, [b1, b2], "B", b2, "working", {at: [0, 0, 6.2]});
  const vCol1 = AF.finding(Fit.clearance(col, cKids()).findings.find(f => f.kind === "boards-collide"));
  const wCol = W.waive(col, vCol1, {note: "Shallow graze"});
  assert.equal(W.match(col, [vCol1]).waived.length, 1);
  S.edit(col, {op: "place", instance: iB, pose: {datum: null, on: null, at: [0, 0, 5.5], turn: [0, 0, 0]}});
  const vColDeeper = AF.finding(Fit.clearance(col, cKids()).findings.find(f => f.kind === "boards-collide"));
  assert.ok(vColDeeper.measure.actual > vCol1.measure.actual, "deeper penetration measured");
  assert.equal(W.match(col, [vColDeeper]).states.get(wCol.id), "stale", "deeper boards-collide turns waiver stale");
  // Back to original depth, then change part body height -> body digest changes -> stale
  S.edit(col, {op: "place", instance: iB, pose: {datum: null, on: null, at: [0, 0, 6.2], turn: [0, 0, 0]}});
  assert.equal(W.match(col, [AF.finding(Fit.clearance(col, cKids()).findings.find(f => f.kind === "boards-collide"))]).waived.length, 1);
  b1.library[0].footprint.bodies3d[0].maxZ = 5.01;
  const vColBody = AF.finding(Fit.clearance(col, cKids()).findings.find(f => f.kind === "boards-collide"));
  assert.equal(W.match(col, [vColBody]).states.get(wCol.id), "stale", "changed body geometry turns boards-collide waiver stale");

  // (b) contact-apart: shift worse beside distance -> stale; flip to turned -> stale
  const plate = (name, layer, pts) => {
    const b = D.project(name, pts.map(([x, y], k) => ({...D.land(String(k + 1), x, y, "N" + k), layer})), [], 30);
    D.publish(b, "F", boardOf(b).items.map((it, k) => D.contact("C" + k, "", it.id)));
    return b;
  };
  const pa = plate("PA", "Top", [[10, 10], [16, 10]]), pb = plate("PB", "Bottom", [[10, 10], [16, 10]]);
  const ap = A.project("Apart");
  const ia = N.install(ap, [pa, pb], "A", pa, "working", {at: [0, 0, 0]});
  const ib = N.install(ap, [pa, pb], "B", pb, "working", {at: [2, 0, 4]});
  const aKids = load(ap, [pa, pb]);
  S.edit(ap, {op: "connect", name: "M", from: [ia, faceOf(pa, "F").id], to: [ib, faceOf(pb, "F").id], pins: faceOf(pa, "F").contacts.map((c, k) => ({from: c.id, to: faceOf(pb, "F").contacts[k].id}))});
  const vAp1 = AF.finding(Fit.clearance(ap, aKids).findings.find(f => f.kind === "contact-apart"));
  const wAp = W.waive(ap, vAp1, {note: "2 mm offset"});
  assert.equal(W.match(ap, [vAp1]).waived.length, 1);
  S.edit(ap, {op: "place", instance: ib, pose: {datum: null, on: null, at: [4, 0, 4], turn: [0, 0, 0]}});
  const vApWorse = AF.finding(Fit.clearance(ap, aKids).findings.find(f => f.kind === "contact-apart"));
  assert.equal(W.match(ap, [vApWorse]).states.get(wAp.id), "stale", "worse contact-apart beside distance turns stale");
  S.edit(ap, {op: "place", instance: ib, pose: {datum: null, on: null, at: [0, 0, 4], turn: [180, 0, 0]}});
  const vApFlip = AF.finding(Fit.clearance(ap, aKids).findings.find(f => f.kind === "contact-apart"));
  assert.equal(W.match(ap, [vApFlip]).states.get(wAp.id), "stale", "contact-apart beside -> turned turns stale");

  // (c) contact-open: mask -> unfitted turns stale
  const demo = D.build({harness: false}), pOpen = copy(demo.product);
  const cardMask = copy(demo.card);
  R.newFrom(cardMask, demo.revisions.card.id, {letter: "B"});
  boardOf(cardMask).items[2].tent = {top: true, bottom: true};
  const rCardMask = D.release(cardMask, "B");
  S.edit(pOpen, {op: "update_revision", source: Object.keys(pOpen).find(k => k.startsWith("assembly.") && pOpen[k].type === "source" && pOpen[k].name === "Card").slice("assembly.".length), revision: rCardMask, instances: [demo.instances.cards[2]]});
  const kidsOpen = () => load(pOpen, [demo.host, cardMask]);
  const fMask = S.report(pOpen, kidsOpen()).findings.find(f => f.kind === "contact-open" && f.reason === "mask");
  assert.ok(fMask, "mask contact-open produced");
  const wOpen = W.waive(pOpen, AF.finding(fMask), {note: "Mask cover accepted"});
  S.edit(pOpen, {op: "set", id: demo.instances.host, values: {variant: demo.noId}});
  const fUnfit = S.report(pOpen, kidsOpen()).findings.find(f => f.kind === "contact-open" && f.reason === "unfitted");
  assert.equal(W.match(pOpen, [AF.finding(fUnfit)]).states.get(wOpen.id), "stale", "contact-open mask -> unfitted turns stale");

  // (d) contact-twice: 2 -> 3 touching boards turns stale
  const dTw = D.build({harness: false}), pTw = copy(dTw.product), w0 = pTw["assembly." + dTw.mates[0]].pins;
  S.edit(pTw, {op: "set", id: dTw.mates[0], values: {pins: [w0[0], w0[1], {...w0[2], to: w0[0].to}]}});
  const vTw2 = AF.finding(S.report(pTw, dTw.children).findings.find(f => f.kind === "contact-twice"));
  const wTw = W.waive(pTw, vTw2, {note: "2 touches"});
  S.edit(pTw, {op: "set", id: dTw.mates[0], values: {pins: [w0[0], {...w0[1], to: w0[0].to}, {...w0[2], to: w0[0].to}]}});
  const vTw3 = AF.finding(S.report(pTw, dTw.children).findings.find(f => f.kind === "contact-twice"));
  assert.equal(W.match(pTw, [vTw3]).states.get(wTw.id), "stale", "contact-twice 2 -> 3 contacts turns stale");

  // (e) cable-wiring: 1 -> 2 wrong role wires turns stale
  const cw = C.product({A: C.board("A", C.header(10), ["+5V", "GND", "SDA", "SCL", "TX", "RX", "IRQ", "CS", "SPARE", "+3V3"], {roles: {3: "data", 4: "clock"}}),
    B: C.board("B", C.header(10), ["+5V", "GND", "SDA", "SCL", "TX", "RX", "IRQ", "CS", "SPARE", "+3V3"], {roles: {3: "clock", 4: "clock"}})});
  cw.cable("W1", {kind: "ribbon"}, [["A", {face: "front", stripe: "first", along: 0}], ["B", {face: "front", stripe: "first", along: 60}]]);
  const vCw1 = AF.finding(cw.report().findings.find(f => f.kind === "cable-wiring"));
  const wCw = W.waive(cw.p, vCw1, {note: "Wire 3 role"});
  const faceB = faceOf(cw.boards.B, "J1");
  S.edit(cw.boards.B, {op: "publish", id: faceB.id, name: "J1", pcb: boardOf(cw.boards.B).id, contacts: faceB.contacts.map(c => c.terminal === "4" ? {...c, role: "data"} : c)});
  const vCw2 = AF.finding(cw.report().findings.find(f => f.kind === "cable-wiring"));
  assert.equal(W.match(cw.p, [vCw2]).states.get(wCw.id), "stale", "cable-wiring 1 -> 2 wrong wires turns stale");

  // (f) child-obsolete: Rev A -> Rev B both obsolete turns stale
  const dObs = D.build({harness: false}), pObs = copy(dObs.product);
  R.setStatus(dObs.card, dObs.revisions.card.id, "obsolete");
  const vObsA = AF.finding(S.report(pObs, dObs.children).findings.find(f => f.kind === "child-obsolete"));
  const wObs = W.waive(pObs, vObsA, {note: "Rev A stock"});
  R.newFrom(dObs.card, dObs.revisions.card.id, {letter: "B"});
  boardOf(dObs.card).items[0].x += 1;
  const rCardB = D.release(dObs.card, "B");
  R.setStatus(dObs.card, rCardB.id, "obsolete");
  const srcCard = Object.keys(pObs).find(k => k.startsWith("assembly.") && pObs[k].type === "source" && pObs[k].name === "Card").slice("assembly.".length);
  S.edit(pObs, {op: "update_revision", source: srcCard, revision: rCardB});
  const vObsB = AF.finding(S.report(pObs, load(pObs, dObs.owners)).findings.find(f => f.kind === "child-obsolete"));
  assert.equal(W.match(pObs, [vObsB]).states.get(wObs.id), "stale", "child-obsolete Rev A -> Rev B turns stale");
}

// ------------------------------------------------------------------ 5. Folded module waivers & child v.carried
{
  const n = N.build(), mod = n.module;
  // Introduce a waivable role-mismatch inside Sensor module and release Rev B (unwaived) + Rev C (active waiver) + Rev D (stale waiver).
  R.newFrom(mod, n.revisions.module.id, {letter: "B"});
  const fS = faceOf(n.sensor, "J1");
  R.newFrom(n.sensor, n.revisions.sensor.id, {letter: "C"});
  D.publish(n.sensor, "J1", fS.contacts.map((c, i) => i === 2 ? {...c, role: "clock"} : c), {id: fS.id});
  const rSensC = D.release(n.sensor, "C");
  const fC = faceOf(n.carrier, "J1");
  R.newFrom(n.carrier, n.revisions.carrier.id, {letter: "B"});
  D.publish(n.carrier, "J1", fC.contacts.map((c, i) => i === 2 ? {...c, role: "data"} : c), {id: fC.id});
  const rCarB = D.release(n.carrier, "B");
  N.choose(mod, n.owners, n.inside.sensor, null, {revision: rSensC});
  N.choose(mod, n.owners, n.inside.carrier, null, {revision: rCarB});
  const rModB = D.release(mod, "B"); // unwaived

  // Parent uses 4 copies of Mod Rev B in Base, 3 copies in Demo (subset!).
  const p = copy(n.product), srcMod = p["assembly." + n.ids.modules[0]].source;
  S.edit(p, {op: "update_revision", source: srcMod, revision: rModB}, load(p, n.owners));
  const kids = () => load(p, n.owners);
  const vBase = AF.finding(S.report(p, kids(), {variant: null}).findings.find(f => f.kind === "cable-wiring" && f.owner));
  assert.equal(vBase.places.length, 4);
  const wFold = W.waive(p, vBase, {note: "Accepted across all 4 modules"});
  // Demo (3 copies ⊆ 4 copies) holds!
  const vDemo = AF.finding(S.report(p, kids(), {variant: n.ids.demo}).findings.find(f => f.kind === "cable-wiring" && f.owner));
  assert.equal(vDemo.places.length, 3);
  assert.equal(W.match(p, [vDemo]).waived.length, 1, "Demo subset holds under Base waiver");
  // Deleting Mod 1 or Mod 2 is symmetric (both turn waiver stale because places references all 4).
  for (const idx of [0, 1]) {
    const del = copy(p);
    S.edit(del, {op: "remove", id: n.ids.modules[idx]});
    assert.equal(W.match(del, [vDemo]).states.get(wFold.id), "stale", "deleting module " + idx + " turns folded waiver stale");
  }
  // Adding a 5th copy exceeds waiver.places -> stale!
  const p5 = copy(p);
  N.install(p5, n.owners, "Module 5", mod, rModB, {product: true});
  const v5 = AF.finding(S.report(p5, load(p5, n.owners), {variant: null}).findings.find(f => f.kind === "cable-wiring" && f.owner));
  assert.equal(v5.places.length, 5);
  assert.equal(W.match(p5, [v5]).states.get(wFold.id), "stale", "5th copy turns 4-copy folded waiver stale");

  // Active waiver inside Module Rev C carries up via v.carried without copying into parent.waivers; stale waiver in Rev D does NOT carry up!
  R.newFrom(mod, rModB.id, {letter: "C"});
  const vOwn = AF.finding(S.report(mod, load(mod, n.owners), {variant: null}).findings.find(f => f.kind === "cable-wiring"));
  W.waive(mod, vOwn, {note: "Module-owned waiver"});
  const rModC = D.release(mod, "C");
  R.newFrom(mod, rModC.id, {letter: "D"});
  mod.waivers.list[0].meaning = '{"tampered":true}'; // force module waiver stale!
  const rModD = D.release(mod, "D");

  const pC = copy(n.product);
  S.edit(pC, {op: "update_revision", source: pC["assembly." + n.ids.modules[0]].source, revision: rModC}, load(pC, n.owners));
  const fC1 = AF.finding(S.report(pC, load(pC, n.owners), {variant: null}).findings.find(f => f.kind === "cable-wiring" && f.owner));
  assert.ok(fC1.carried && fC1.carried.from === "Sensor module Rev C", "active child waiver carries up");
  const mC = W.match(pC, [fC1]);
  assert.equal(mC.waived.length, 1);
  assert.equal(mC.waived[0].record.store, "child");
  assert.equal(pC.waivers, undefined, "parent.waivers untouched");

  const pD = copy(n.product);
  S.edit(pD, {op: "update_revision", source: pD["assembly." + n.ids.modules[0]].source, revision: rModD}, load(pD, n.owners));
  const fD1 = AF.finding(S.report(pD, load(pD, n.owners), {variant: null}).findings.find(f => f.kind === "cable-wiring" && f.owner));
  assert.equal(fD1.carried, undefined, "stale child waiver does NOT carry up");
  assert.equal(W.match(pD, [fD1]).active.length, 1);
}

// ------------------------------------------------------------------ 6. Parity across all surfaces + Release edge cases
require("../support/async-suite.cjs")(async () => {
  const demo = D.build({harness: false}), p = copy(demo.product);
  // 0-pose passes check with not_checked
  const c0 = Chk.headless("check", {domains: ["assembly"]}, envOf(p, demo.children));
  assert.equal(c0.passed, true);
  assert.deepEqual(c0.not_checked, ["placement and clearance"]);

  // Partial placement adds unassessed diagnostic and fails check
  const pPart = copy(p);
  S.edit(pPart, {op: "place", instance: demo.instances.host, pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}});
  const cPart = Chk.headless("check", {domains: ["assembly"]}, envOf(pPart, demo.children));
  assert.equal(cPart.passed, false);
  assert.ok(cPart.diagnostics.some(d => d.code === "unassessed"));

  // Fatal clearance severity + contact-open + child-unreleased: exact parity across all surfaces!
  const pAll = copy(p);
  S.edit(pAll, {op: "set_clearance", gap: 5, severity: "fatal"});
  S.edit(pAll, {op: "set", id: demo.instances.host, values: {variant: demo.noId}});
  S.edit(pAll, {op: "place", instance: demo.instances.host, pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}});
  demo.instances.cards.forEach((cid, i) => S.edit(pAll, {op: "place", instance: cid, pose: {datum: null, on: null, at: [i * 30, 0, 2.5], turn: [0, 0, 0]}}));
  const evalOut = AF.evaluate(pAll, demo.children);
  const checkOut = Chk.headless("check", {domains: ["assembly"]}, envOf(pAll, demo.children));
  const prevMCPFolder = globalThis.WaffleMCPFolder;
  const ahCtx = {project: () => pAll, page: list => ({items: list, total: list.length, next_offset: null}), stepMeshes: new Map()};
  let repOut;
  try {
    for (const [k, c] of demo.children) {
      globalThis.WaffleMCPFolder = {child: () => c};
      AH.headless("assembly_child", {keys: [k]}, ahCtx);
    }
    repOut = AH.headless("assembly_report", {section: "findings"}, ahCtx);
  } finally { globalThis.WaffleMCPFolder = prevMCPFolder; }
  const repItems = repOut.untrusted_design_text.items;
  assert.equal(checkOut.counts.fatal > 0, true, "fatal clearance severity preserved");
  assert.deepEqual(checkOut.items.map(i => [i.key, i.severity]), repItems.map(i => [i.key, i.severity]), "check and assembly_report(findings) match exactly");
  assert.equal(checkOut.counts.fatal + checkOut.counts.error, repOut.blocking, "blocking counts match");
  // Store / problemReport parity
  Chk.clear();
  Chk.publish("assembly", "project", evalOut.raw, AF.finding);
  const pr = Chk.problemReport(pAll);
  assert.deepEqual(pr.active.map(v => v.key).sort(), checkOut.items.map(i => i.key).sort(), "problemReport matches check");
  Chk.clear();
  // Worker parity (given forwards rules/erc/waivers)
  const wRead = reader(demo.owners);
  await wRead.load(pAll);
  const wRep = await wRead.ask("assembly.report", {product: J.given(pAll)});
  const wFit = await wRead.ask("assembly.clearance", {product: J.given(pAll)});
  assert.deepEqual(wRep.report.findings.map(f => [f.key, f.severity]), evalOut.report.findings.map(f => [f.key, f.severity]), "worker report matches");
  assert.deepEqual(wFit.findings.map(f => [f.key, f.severity]), evalOut.fit.findings.map(f => [f.key, f.severity]), "worker clearance matches");
  // Gate handles fatal clearance as blocking
  const gateAll = X.gate(pAll, demo.children, {build: 1, fit: evalOut.fit});
  assert.equal(gateAll.find(r => r.kind === "boards-close").status, "fail", "fatal boards-close blocks release gate");

  // child-unreleased is a hint: check passes while release gate blocks
  const pUnrel = copy(p);
  const srcCard = Object.keys(pUnrel).find(k => k.startsWith("assembly.") && pUnrel[k].type === "source" && pUnrel[k].name === "Card").slice("assembly.".length);
  const cardDirty = copy(demo.card);
  R.newFrom(cardDirty, demo.revisions.card.id, {letter: "B"});
  boardOf(cardDirty).items[0].x += 1;
  S.edit(pUnrel, {op: "update_revision", source: srcCard, revision: "working"});
  const cUnrel = Chk.headless("check", {domains: ["assembly"]}, envOf(pUnrel, load(pUnrel, [demo.host, cardDirty])));
  assert.equal(cUnrel.passed, true, "child-unreleased passes design check");
  assert.ok(cUnrel.items.some(i => i.check === "assembly.child-unreleased" && i.severity === "hint"));
  const gUnrel = X.gate(pUnrel, load(pUnrel, [demo.host, cardDirty]), {build: 1});
  assert.equal(gUnrel.find(r => r.kind === "child-unreleased").status, "fail", "child-unreleased blocks release gate");

  // Release: draft waivers applied BEFORE freeze() and designHash (Store.matchesDesign === true), "waivers" in apply().keys;
  // already-released revision stores waivers ONLY in record.waivers.
  const pRel = copy(p);
  S.edit(pRel, {op: "set", id: demo.instances.host, values: {variant: demo.noId}});
  const pRelBefore = copy(pRel), beforeHash = globalThis.WaffleRelease.designHash(pRelBefore);
  const gRel = X.gate(pRel, demo.children, {build: 1});
  const ovRel = gRel.filter(r => r.status === "fail").map(r => ({check: r.id, reason: "Approved for Rev A"}));
  const madeA = X.release(pRel, demo.children, {build: 1, date: DATE, freeze: {letter: "A"}, overrides: ovRel});
  const applied = X.apply(pRel, madeA.edit);
  assert.ok(applied.keys.includes("waivers"), "apply().keys includes waivers");
  assert.equal(pRel.waivers.list.length, 1, "waiver persisted on draft before freeze");
  const frozenSnap = Store.designOf(pRel, pRel.revisions[0].id);
  assert.equal(Store.matchesDesign(pRel, frozenSnap), true, "Store.matchesDesign === true after freeze with draft waiver");
  assert.notEqual(madeA.record.designHash, beforeHash, "designHash includes applied waivers");
  assert.equal(madeA.record.designHash, globalThis.WaffleRelease.designHash({...pRelBefore, waivers: pRel.waivers}), "designHash equals draft with applied waiver");
  // Already-released revision: new waiver goes ONLY to record.waivers, leaving product.waivers untouched.
  const pFixed = copy(p);
  const frozenRev = R.freeze(pFixed, {date: DATE, letter: "A"});
  assert.equal(frozenRev.letter, "A");
  const pFixedOpen = copy(p);
  S.edit(pFixedOpen, {op: "set", id: demo.instances.host, values: {variant: demo.noId}});
  R.freeze(pFixedOpen, {date: DATE, letter: "A"});
  const gFro = X.gate(pFixedOpen, demo.children, {build: 1});
  const madeFro = X.release(pFixedOpen, demo.children, {build: 1, date: DATE, overrides: gFro.filter(r => r.status === "fail").map(r => ({check: r.id, reason: "Late waiver"}))});
  assert.equal(madeFro.edit.waivers, undefined, "already-released product does not mutate product.waivers");
  assert.equal(madeFro.record.waivers.length, 1, "already-released waiver recorded in record.waivers");
  X.apply(pFixedOpen, madeFro.edit);
  assert.equal(pFixedOpen.waivers, undefined, "product.waivers remains untouched on released revision");

  // Base design clearance runs even when build omits Base (builds only a variant)
  const pBase = copy(p);
  const vOnly = V.create(pBase, {name: "OnlyHost"}).id;
  for (const cid of demo.instances.cards) S.edit(pBase, {op: "choose", id: cid, variant: vOnly, values: {installed: false}});
  S.edit(pBase, {op: "place", instance: demo.instances.host, pose: {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]}});
  S.edit(pBase, {op: "place", instance: demo.instances.cards[0], pose: {datum: null, on: null, at: [0, 0, 0.2], turn: [0, 0, 0]}});
  const fitV = Fit.clearance(pBase, demo.children, {variant: vOnly});
  assert.equal(fitV.findings.filter(f => f.kind === "boards-collide").length, 0, "variant OnlyHost has no collision");
  const gBase = X.gate(pBase, demo.children, {build: [{variant: vOnly, quantity: 1}], fit: [fitV]});
  assert.equal(gBase.find(r => r.kind === "boards-collide")?.status, "fail", "Base design collision caught even when Base omitted from build");

  // >50 blocking findings expose ALL keys in blocking_keys (no silent 50-item truncation)
  const many = Array.from({length: 60}, (_, i) => ({key: JSON.stringify(["boards-collide", demo.instances.host, "part" + i]), kind: "boards-collide", severity: "Error", depth: 0.5, text: "Overlap " + i + ".", ends: [{instance: demo.instances.host, part: "board"}, {instance: demo.instances.cards[0], object: "part" + i}]}));
  const gMany = X.gate(p, demo.children, {build: 1, fit: {findings: many}}), colRow = gMany.find(r => r.kind === "boards-collide");
  assert.equal(colRow.items.length, 50);
  assert.equal(colRow.more, 10);
  assert.equal(colRow.blocking_keys.length, 60, "all 60 blocking finding keys exposed without truncation");

  // ------------------------------------------------------------------ 7. Regression: format-2 revisionFiles() preserves seededId() for 0.8.9 snapshot identity
  {
    const M = globalThis.WaffleFormat2Model, F2 = globalThis.WaffleFormat2;
    const plain = A.project("Plain089");
    plain.units = "mm";
    plain.erc = {matrix: {}};
    plain.waivers = {version: 1, list: []};
    const revA = R.freeze(plain, {date: DATE, letter: "A"});
    // Verify revisionFiles() assigns seededIds (derived from waffle-revision-id) to non-revision projectSettings,
    // NOT projectSettingId(manifestId, key), so 0.8.9 frozen snapshots keep byte-identical manifest row IDs.
    const {revisions: _r, revisionStore: _rs, ...design} = plain;
    const rf = M.revisionFiles(design);
    const rfManifest = M.parse(rf.files[0].bytes, {kind: "project"});
    const settingRows = [...rfManifest.records()].filter(r => r.kind === "projectSetting" && r.key !== "revision");
    assert.ok(settingRows.length >= 3, "plain project has units, erc, waivers settings");
    const derived = text => {
      const h = F2.sha256(new TextEncoder().encode(text));
      return h.slice(0, 8) + "-" + h.slice(8, 12) + "-7" + h.slice(13, 16) + "-" + (8 | parseInt(h[16], 16) & 3).toString(16) + h.slice(17, 20) + "-" + h.slice(20, 32);
    };
    const seededSet = new Set(Array.from({length: 20}, (_, i) => derived("waffle-revision-id\0manifest\0" + (i + 1))));
    for (const row of settingRows) {
      const psId = derived("waffle-project-setting\0" + rfManifest.header.id + "\0" + row.key);
      assert.notEqual(row.id, psId, "revisionFiles() must use seededId(), not projectSettingId(), for " + row.key);
      assert.ok(seededSet.has(row.id), "revisionFiles() setting row uses exact 0.8.9 seededId() for " + row.key);
    }
    // Normal save (fromEditor) still uses deterministic projectSettingId for new project settings.
    const saved = M.fromEditor(design);
    const savedUnits = [...saved.manifest.records()].find(r => r.kind === "projectSetting" && r.key === "units");
    assert.equal(savedUnits.id, derived("waffle-project-setting\0" + saved.manifest.header.id + "\0units"), "normal save uses deterministic projectSettingId");
    // Unchanged draft matches Rev A snapshot: keepDraft returns null (no spurious Rev B draft) and sameDesign holds.
    const snap = Store.snapshot(plain, design);
    assert.equal(Store.keepDraft(plain, snap, {record: plain.revision, base: revA}), null, "keepDraft creates no spurious draft on unchanged design");
    assert.equal(Store.sameDesign(snap, rf), true, "sameDesign matches frozen Rev A");
  }

  // ------------------------------------------------------------------ 8. Regression: direct role-mismatch and wrong flat cables never double-report assembly.supply
  {
    // 8a. Direct mate joining +5V (role power) to GND (role ground) emits role-mismatch and 0 assembly.supply errors.
    const h = C.header(2), bA = C.board("A", h, ["+5V", "SIG"], {roles: {1: "power", 2: "signal"}});
    const bB = C.board("B", h, ["GND", "SIG"], {roles: {1: "ground", 2: "signal"}});
    const qDirect = C.product({A: bA, B: bB});
    const faceA = faceOf(bA, "J1"), faceB = faceOf(bB, "J1");
    qDirect.edit({op: "connect", name: "M1", from: [qDirect.id("A"), faceA.id], to: [qDirect.id("B"), faceB.id],
      pins: [{from: faceA.contacts[0].id, to: faceB.contacts[0].id}, {from: faceA.contacts[1].id, to: faceB.contacts[1].id}]});
    const rDirect = qDirect.report();
    assert.equal(rDirect.findings.filter(f => f.kind === "role-mismatch").length, 1, "direct power-vs-ground emits role-mismatch");
    assert.equal(rDirect.findings.filter(f => f.kind === "supply").length, 0, "direct role-mismatch does not double-report assembly.supply");

    // 8b. Reversed 10-way ribbon cable (+5V pin 1, GND pin 10) emits cable-wiring and 0 assembly.supply errors.
    const h10 = C.header(10), nets10 = ["+5V", "SDA", "SCL", "TX", "RX", "IRQ", "CS", "SPARE", "SIG", "GND"];
    const qRev = C.product({A: C.board("A", h10, nets10), B: C.board("B", h10, nets10)});
    qRev.cable("W1", {kind: "ribbon", ways: 10, pitch: 1.27, supply: "parts"}, [["A", {along: 0, face: "front", stripe: "first"}], ["B", {along: 60, face: "front", stripe: "last"}]]);
    const rRev = qRev.report();
    assert.equal(rRev.findings.filter(f => f.kind === "cable-wiring").length, 1, "reversed 10-way ribbon emits cable-wiring");
    assert.equal(rRev.findings.filter(f => f.kind === "supply").length, 0, "reversed 10-way ribbon does not double-report assembly.supply");

    // 8c. Row-exchanged 6-way ribbon cable (+5V/+3V3) emits cable-wiring and 0 assembly.supply errors.
    const h6 = C.header(6), nets6 = ["+5V", "+3V3", "SDA", "SCL", "TX", "RX"];
    const qRow = C.product({A: C.board("A", h6, nets6), B: C.board("B", h6, nets6)});
    qRow.cable("W1", {kind: "ribbon", ways: 6, pitch: 1.27, supply: "parts"}, [["A", {along: 0, face: "front", stripe: "first"}], ["B", {along: 60, face: "front", stripe: "first"}, {behind: true}]]);
    const rRow = qRow.report();
    assert.equal(rRow.findings.filter(f => f.kind === "cable-wiring").length, 1, "row-exchanged 6-way ribbon emits cable-wiring");
    assert.equal(rRow.findings.filter(f => f.kind === "supply").length, 0, "row-exchanged 6-way ribbon does not double-report assembly.supply");
  }

  // ------------------------------------------------------------------ 9. Regression: release gate keeps distinct (key, meaning), unions places, keeps worst measure
  {
    // 9a. Multi-variant same v.key with distinct v.meaning (Europe wire 3 wrong role, US wire 4 wrong role).
    const h6m = C.header(6);
    const bHost = C.board("HostMV", h6m, ["SIG1", "SIG2", "SIG3", "SIG4", "SIG5", "SIG6"], {roles: {1: "a", 2: "b", 3: "c", 4: "d", 5: "e", 6: "f"}});
    const bCard = C.board("CardMV", h6m, ["SIG1", "SIG2", "SIG3", "SIG4", "SIG5", "SIG6"], {roles: {1: "a", 2: "b", 3: "wrong_eu", 4: "d", 5: "e", 6: "f"}});
    const rHost = D.release(bHost, "A"), rEU = D.release(bCard, "A");
    R.newFrom(bCard, rEU.id, {letter: "B"});
    const cardFaceKey = Object.keys(bCard).find(k => k.startsWith("interface."));
    bCard[cardFaceKey].contacts.find(c => c.terminal === "3").role = "c";
    bCard[cardFaceKey].contacts.find(c => c.terminal === "4").role = "wrong_us";
    const rUS = D.release(bCard, "B");
    const mv = A.project("MultiVar"), mvOwners = [bHost, bCard];
    const mvEdit = op => S.edit(mv, op, load(mv, mvOwners));
    mvEdit({op: "add_board", name: "Host", project: D.about(bHost), pcb: boardOf(bHost).id, revision: rHost, variant: null});
    mvEdit({op: "add_board", name: "Card", project: D.about(bCard), pcb: boardOf(bCard).id, revision: rEU, variant: null});
    const mvHost = idOf(mv, "instance", "Host"), mvCard = idOf(mv, "instance", "Card");
    mvEdit({op: "connect_cable", name: "W1", cable: {kind: "ribbon", ways: 6, pitch: 1.27, supply: "parts", ends: [{along: 0, face: "front", stripe: "first"}, {along: 60, face: "front", stripe: "first"}]},
      plugs: [{on: [mvHost, faceOf(bHost, "J1").id]}, {on: [mvCard, faceOf(bCard, "J1").id]}]});
    const vEU = V.create(mv, {name: "Europe"}).id, vUS = V.create(mv, {name: "US"}).id;
    mvEdit({op: "choose", id: mvCard, variant: vUS, values: {revision: rUS}});
    const mvKids = load(mv, mvOwners);
    const fEU = AF.finding(S.report(mv, mvKids, {variant: vEU}).findings.find(f => f.kind === "cable-wiring"));
    const fUS = AF.finding(S.report(mv, mvKids, {variant: vUS}).findings.find(f => f.kind === "cable-wiring"));
    assert.equal(fEU.key, fUS.key, "Europe and US share identical finding key");
    assert.notEqual(fEU.meaning, fUS.meaning, "Europe and US have distinct meanings");
    // Waive ONLY Europe -> gate for [Europe, US] must STILL fail for unwaived US!
    const mvOnlyEU = copy(mv);
    W.waive(mvOnlyEU, fEU, {note: "EU accepted"});
    const gOnlyEU = X.gate(mvOnlyEU, mvKids, {build: [{variant: vEU, quantity: 1}, {variant: vUS, quantity: 1}]});
    assert.equal(gOnlyEU.find(r => r.kind === "cable-wiring")?.status, "fail", "unwaived US meaning blocks gate even when EU meaning is waived");
    // Override the row in release() -> waives BOTH distinct (key, meaning) findings on draft before freeze()!
    const mvBoth = copy(mv);
    const gBoth = X.gate(mvBoth, mvKids, {build: [{variant: vEU, quantity: 1}, {variant: vUS, quantity: 1}]});
    const cwRow = gBoth.find(r => r.kind === "cable-wiring");
    const relBoth = X.release(mvBoth, mvKids, {build: [{variant: vEU, quantity: 1}, {variant: vUS, quantity: 1}], date: DATE, freeze: {letter: "A"},
      overrides: [{check: cwRow.id, reason: "Accepted both variants"}]});
    X.apply(mvBoth, relBoth.edit);
    assert.equal(mvBoth.waivers.list.length, 2, "both distinct (key, meaning) waivers persisted on draft");
    assert.equal(relBoth.record.waivers.length, 2, "both distinct (key, meaning) waivers recorded in release record");
    assert.equal(X.gate(mvBoth, mvKids, {build: [{variant: vEU, quantity: 1}, {variant: vUS, quantity: 1}]}).find(r => r.kind === "cable-wiring")?.status, "pass", "gate passes once both meanings waived");

    // 9b. Nested product: Demo installs 3 copies, Base installs 4 copies -> waiving Demo (3 places) must NOT let Base's 4th copy pass gate!
    const n4 = N.build();
    // Break a wire inside Sensor module Rev B so every copy of Sensor module has an error.
    R.newFrom(n4.module, n4.revisions.module.id, {letter: "B"});
    const modRun = n4.module["assembly." + n4.inside.cable];
    const modCab = n4.module["assembly." + modRun.cable];
    modCab.ends[1].stripe = "last"; // reversed cable inside module
    const revModB = D.release(n4.module, "B");
    const modSrcId = Object.keys(n4.product).find(k => k.startsWith("assembly.") && n4.product[k].type === "source" && n4.product[k].pcb === null).slice("assembly.".length);
    n4.edit({op: "update_revision", source: modSrcId, revision: revModB});
    const n4Kids = n4.children;
    const fDemo3 = AF.finding(S.report(n4.product, n4Kids, {variant: n4.ids.demo}).findings.find(f => f.kind === "cable-wiring"));
    const fBase4 = AF.finding(S.report(n4.product, n4Kids, {variant: null}).findings.find(f => f.kind === "cable-wiring"));
    assert.equal(fDemo3.places.length, 3);
    assert.equal(fBase4.places.length, 4);
    const n4Waived3 = copy(n4.product);
    W.waive(n4Waived3, fDemo3, {note: "Waived 3 copies in Demo"});
    const gDemo3 = X.gate(n4Waived3, n4Kids, {build: [{variant: n4.ids.demo, quantity: 1}]});
    assert.equal(gDemo3.find(r => r.kind === "cable-wiring")?.status, "fail", "Base's unwaived 4th copy blocks gate even when Demo's 3 copies were waived");
    // Overriding in release() updates waiver to all 4 places so subsequent gate passes.
    const rel4 = X.release(n4Waived3, n4Kids, {build: [{variant: n4.ids.demo, quantity: 1}], date: DATE,
      overrides: gDemo3.filter(r => r.status === "fail").map(r => ({check: r.id, reason: "Accept all 4 copies"}))});
    X.apply(n4Waived3, rel4.edit);
    assert.equal(n4Waived3.waivers.list.find(w => w.check === "assembly.cable-wiring").places.length, 4, "waiver updated to cover all 4 places");
    assert.equal(X.gate(n4Waived3, n4Kids, {build: [{variant: n4.ids.demo, quantity: 1}]}).find(r => r.kind === "cable-wiring")?.status, "pass");

    // 9c. Same (key, meaning) across two variants keeps the worst measure AND its text (0.3 mm beats 0.6 mm).
    const pWorst = copy(demo.product);
    S.edit(pWorst, {op: "set_clearance", gap: 1, severity: "error"});
    const vWide = V.create(pWorst, {name: "Wide"}).id, vTight = V.create(pWorst, {name: "Tight"}).id;
    const closeAt = (dist, sev = "Error") => ({findings: [{key: JSON.stringify(["boards-close", demo.instances.host, "board", demo.instances.cards[0], "board"]), kind: "boards-close", severity: sev, distance: dist, gap: 1, values: [dist, 1], text: "Boards " + dist + " mm apart.", ends: [{instance: demo.instances.host, part: "board"}, {instance: demo.instances.cards[0], part: "board"}]}]});
    W.waive(pWorst, AF.finding(closeAt(0.6).findings[0]), {note: "0.6 mm accepted"});
    const gWorst = X.gate(pWorst, demo.children, {build: [{variant: vWide, quantity: 1}, {variant: vTight, quantity: 1}], fit: [closeAt(0.6), closeAt(0.3)], baseFit: {findings: []}});
    const worstRow = gWorst.find(r => r.kind === "boards-close");
    assert.equal(worstRow?.status, "fail", "worse measure 0.3 mm in second variant fails gate even when 0.6 mm is waived");
    assert.match(worstRow.items[0].text, /0\.3 mm/, "gate item text reflects the worse 0.3 mm distance, not the waived 0.6 mm");

    // 9d. Same (key, meaning) with Warning in variant A and Error in variant B promotes to Error regardless of build order.
    const pSev = copy(demo.product);
    const vW = V.create(pSev, {name: "WarnVar"}).id, vE = V.create(pSev, {name: "ErrVar"}).id;
    const gWE = X.gate(pSev, demo.children, {build: [{variant: vW, quantity: 1}, {variant: vE, quantity: 1}], fit: [closeAt(0.4, "Warning"), closeAt(0.4, "Error")], baseFit: {findings: []}});
    const gEW = X.gate(pSev, demo.children, {build: [{variant: vE, quantity: 1}, {variant: vW, quantity: 1}], fit: [closeAt(0.4, "Error"), closeAt(0.4, "Warning")], baseFit: {findings: []}});
    assert.equal(gWE.find(r => r.kind === "boards-close")?.status, "fail", "Warning then Error promotes to fail");
    assert.equal(gEW.find(r => r.kind === "boards-close")?.status, "fail", "Error then Warning stays fail");
  }

  // ------------------------------------------------------------------ 10. Regression: ladderFindings child-obsolete carries source row UUID & root so draft waivers persist
  {
    const pObs = copy(demo.product);
    const cardObs = copy(demo.card);
    R.setStatus(cardObs, demo.revisions.card.id, "obsolete");
    for (const cid of demo.instances.cards) S.edit(pObs, {op: "set", id: cid, values: {installed: false}});
    const obsKids = load(pObs, [demo.host, cardObs]);
    const lad = globalThis.WaffleAssemblyTree.ladder(pObs, obsKids);
    const cardSrcId = Object.keys(pObs).find(k => k.startsWith("assembly.") && pObs[k].type === "source" && pObs[k].name === "Card").slice("assembly.".length);
    const obsStep = lad.used.find(s => s.state === "obsolete");
    assert.equal(obsStep.source, cardSrcId, "ladder obsolete step carries top-level source row UUID");
    assert.equal(obsStep.root, demo.revisions.card.root, "ladder obsolete step carries revision root");
    const gObs = X.gate(pObs, obsKids, {build: 1});
    const obsRow = gObs.find(r => r.kind === "child-obsolete");
    assert.equal(obsRow?.status, "fail", "uninstalled obsolete child blocks gate");
    const relObs = X.release(pObs, obsKids, {build: 1, date: DATE, freeze: {letter: "A"},
      overrides: gObs.filter(r => r.status === "fail").map(r => ({check: r.id, reason: "Card Rev A obsolete accepted"}))});
    X.apply(pObs, relObs.edit);
    assert.ok(pObs.waivers?.list?.some(w => w.check === "assembly.child-obsolete" && w.places[0].id === cardSrcId), "child-obsolete draft waiver persisted with valid source row UUID");
    assert.equal(Store.matchesDesign(pObs, Store.designOf(pObs, pObs.revisions[0].id)), true, "frozen snapshot matches design with persisted child-obsolete waiver");
    assert.equal(X.gate(pObs, obsKids, {build: 1}).find(r => r.kind === "child-obsolete")?.status, "pass", "re-running gate passes after child-obsolete waiver persists");
  }

  // ------------------------------------------------------------------ 11. Regression: unbounded pose.at / pose.turn / opens.at and extreme spatial spans in clearance()
  {
    const Rows = globalThis.WaffleAssemblyRows;
    const pBad = copy(demo.product);
    pBad["assembly." + demo.instances.host].pose = {datum: null, on: null, at: [1e20, 0, 0], turn: [0, 0, 0]};
    pBad["assembly." + demo.instances.cards[0]].pose = {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]};
    const readBad = Rows.read(pBad);
    assert.ok(readBad.problems.some(pr => pr.id === demo.instances.host && pr.reason === "damaged"), "pose.at = 1e20 rejected as damaged row");
    const t0 = Date.now();
    const fitBad = Fit.clearance(pBad, demo.children, {variant: null});
    assert.ok(Date.now() - t0 < 2000, "clearance() finishes quickly on hostile 1e20 pose without infinite loop");
    assert.equal(fitBad.complete, false);

    // pose.turn and joint opens.at bounds
    const pTurn = copy(demo.product);
    pTurn["assembly." + demo.instances.host].pose = {datum: null, on: null, at: [0, 0, 0], turn: [1e20, 0, 0]};
    assert.ok(Rows.read(pTurn).problems.some(pr => pr.id === demo.instances.host && pr.reason === "damaged"), "pose.turn = 1e20 rejected as damaged");
    assert.ok(Rows.jointCheck([{at: [1e20, 0, 0], dir: [0, 0, 1]}, 0, {}]), "joint opens.at = 1e20 rejected as damaged");

    // Valid large-span poses (within 1e6 coord limit, huge spatial grid span) use sweep-and-prune fallback and still catch collisions!
    const pWide = copy(demo.product);
    pWide["assembly." + demo.instances.host].pose = {datum: null, on: null, at: [0, 0, 0], turn: [0, 0, 0]};
    pWide["assembly." + demo.instances.cards[0]].pose = {datum: null, on: null, at: [9e5, 0, 0], turn: [0, 0, 0]};
    pWide["assembly." + demo.instances.cards[1]].pose = {datum: null, on: null, at: [9e5, 0, 0], turn: [0, 0, 0]};
    const t1 = Date.now();
    const fitWide = Fit.clearance(pWide, demo.children, {variant: null});
    assert.ok(Date.now() - t1 < 2000, "clearance() on 9e5 mm span finishes fast via sweep-and-prune fallback");
    assert.ok(fitWide.findings.some(f => f.kind === "boards-collide"), "sweep-and-prune fallback still catches collision at 9e5 mm");
  }

  // ------------------------------------------------------------------ 12. Regression: revisionFiles() key-order independence under seededIds & matchesDesign() after fromEditor
  {
    const M = globalThis.WaffleFormat2Model, F2 = globalThis.WaffleFormat2;
    const base = A.project("KeyOrder");
    const p1 = {...copy(base), fooSetting: {a: 1}, barSetting: {b: 2}};
    const p2 = {...copy(base), barSetting: {b: 2}, fooSetting: {a: 1}};
    const rf1 = M.revisionFiles(p1), rf2 = M.revisionFiles(p2);
    assert.equal(Buffer.compare(Buffer.from(rf1.files[0].bytes), Buffer.from(rf2.files[0].bytes)), 0, "revisionFiles() manifest bytes are independent of projectSetting key insertion order");

    // Round-trip through fromEditor (SHA-256 projectSettingId order) -> projectOfFiles -> matchesDesign()
    const live = {...copy(base), units: "mm", erc: {matrix: {}}, waivers: {version: 1, list: []}};
    const conv = M.fromEditor(live);
    const fileMap = new Map(conv.files.map(({path, file}) => [path, F2.serialize(file)]));
    const frozen = M.projectOfFiles(fileMap, conv.manifestPath);
    assert.equal(Store.matchesDesign(live, frozen), true, "matchesDesign() holds when live and frozen have different projectSetting insertion order");
  }

  // ------------------------------------------------------------------ 13. Regression: Release dialog host.designFiles(override) + multi-variant (key, meaning) merge before freeze()
  {
    const M = globalThis.WaffleFormat2Model, F2 = globalThis.WaffleFormat2;
    const makeDesignFiles = proj => override => {
      const merged = {...copy(proj), ...(override || {})};
      const conv = M.fromEditor(merged);
      return {manifestPath: conv.manifestPath, files: conv.files.map(({path, file}) => ({path, bytes: F2.serialize(file)})), refs: [], payloads: []};
    };

    const jobOverrides = (proj, kids, build) => X.gate(proj, kids, {build}).filter(r => r.status === "fail" && r.job).map(r => ({check: r.id, reason: "Child board DRC ok"}));

    // 13a. Draft release with waiver in desktop Format-2 folder mode (host.designFiles(override))
    {
      const pFolder = copy(demo.product);
      // Break a contact role to create a waivable blocking error
      const m0 = pFolder["assembly." + demo.mates[0]];
      const [first, second] = m0.pins;
      m0.pins = [{...first, to: second.to}, {...second, to: first.to}, ...m0.pins.slice(2)];
      const rep = S.report(pFolder, demo.children, {variant: null});
      const merged = X.mergeFindings([["Base design", rep.findings, new Map()]]);
      const draftCopy = copy(pFolder);
      for (const {v} of merged) if (v && AF.stopsRelease(v) && !v.final) W.waive(draftCopy, v, {holds: "until-changed", note: "Prototype swap ok", date: DATE});
      const files = makeDesignFiles(pFolder)({waivers: draftCopy.waivers});
      const frozen = X.freeze(draftCopy, [], {letter: "A", notes: "", files, date: DATE});
      const made = X.release(draftCopy, demo.children, {build: 1, date: DATE, overrides: jobOverrides(draftCopy, demo.children, 1), frozen});
      X.apply(pFolder, {...made.edit, waivers: draftCopy.waivers});
      assert.equal(Store.matchesDesign(pFolder, Store.designOf(pFolder, pFolder.revisions[0].id)), true, "draft waiver with Format-2 designFiles(override) matchesDesign");
      assert.doesNotThrow(() => Store.checkWorkingRelease(pFolder), "checkWorkingRelease passes with Format-2 designFiles(override) waiver");
    }

    // 13b. Draft release with ladder.takes (auto-pinning working child to Rev A) in desktop Format-2 folder mode
    {
      const pTakes = copy(demo.product);
      const cardSrcId = Object.keys(pTakes).find(k => k.startsWith("assembly.") && pTakes[k].type === "source" && pTakes[k].name === "Card").slice("assembly.".length);
      pTakes["assembly." + cardSrcId].revision = "working";
      const takesKids = load(pTakes, [demo.host, demo.card]);
      const lad = globalThis.WaffleAssemblyTree.ladder(pTakes, takesKids);
      assert.equal(lad.takes.length, 1, "working child identical to Rev A produces 1 take");
      const pinnedCopy = X.pinned(pTakes, lad.takes);
      const override = {["assembly." + cardSrcId]: pinnedCopy["assembly." + cardSrcId]};
      const files = makeDesignFiles(pTakes)(override);
      const frozen = X.freeze(pTakes, lad.takes, {letter: "A", notes: "", files, date: DATE});
      const made = X.release(pTakes, takesKids, {build: 1, date: DATE, overrides: jobOverrides(pTakes, takesKids, 1), frozen});
      X.apply(pTakes, made.edit);
      assert.equal(pTakes["assembly." + cardSrcId].revision.letter, "A", "pinned source row updated on live project");
      assert.equal(Store.matchesDesign(pTakes, Store.designOf(pTakes, pTakes.revisions[0].id)), true, "ladder.takes with Format-2 designFiles(override) matchesDesign");
      assert.doesNotThrow(() => Store.checkWorkingRelease(pTakes), "checkWorkingRelease passes with Format-2 designFiles(override) takes");
    }

    // 13c. Multi-variant Demo (3 places) + Base design (4 places) folded finding merged via Rel.mergeFindings before freeze()
    {
      const n4 = N.build();
      R.newFrom(n4.module, n4.revisions.module.id, {letter: "B"});
      const modRun = n4.module["assembly." + n4.inside.cable];
      const modCab = n4.module["assembly." + modRun.cable];
      modCab.ends[1].stripe = "last";
      const revModB = D.release(n4.module, "B");
      const modSrcId = Object.keys(n4.product).find(k => k.startsWith("assembly.") && n4.product[k].type === "source" && n4.product[k].pcb === null).slice("assembly.".length);
      n4.edit({op: "update_revision", source: modSrcId, revision: revModB});
      const n4Kids = n4.children, pMulti = copy(n4.product);
      const rDemo = S.report(pMulti, n4Kids, {variant: n4.ids.demo});
      const rBase = S.report(pMulti, n4Kids, {variant: null});
      const merged = X.mergeFindings([["Demo", rDemo.findings, new Map()], ["Base design", rBase.findings, new Map()]]);
      const cw = merged.find(x => x.v?.check === "assembly.cable-wiring");
      assert.equal(cw.v.places.length, 4, "mergeFindings unions Demo (3) + Base (4) places to 4");
      const draftCopy = copy(pMulti);
      for (const {v} of merged) if (v && AF.stopsRelease(v) && !v.final) W.waive(draftCopy, v, {holds: "until-changed", note: "Accept all 4 places", date: DATE});
      const files = makeDesignFiles(pMulti)({waivers: draftCopy.waivers});
      const frozen = X.freeze(draftCopy, [], {letter: "A", notes: "", files, date: DATE});
      const buildArg = [{variant: n4.ids.demo, quantity: 1}];
      const made = X.release(draftCopy, n4Kids, {build: buildArg, date: DATE, overrides: jobOverrides(draftCopy, n4Kids, buildArg), frozen});
      X.apply(pMulti, {...made.edit, waivers: draftCopy.waivers});
      assert.equal(pMulti.waivers.list.find(w => w.check === "assembly.cable-wiring").places.length, 4);
      assert.equal(Store.matchesDesign(pMulti, Store.designOf(pMulti, pMulti.revisions[0].id)), true, "multi-variant Demo+Base draft release matchesDesign");
      assert.doesNotThrow(() => Store.checkWorkingRelease(pMulti), "multi-variant Demo+Base checkWorkingRelease passes");
    }

    // 13d. Multi-variant Europe + US hitting the SAME key with TWO DISTINCT meanings merged via Rel.mergeFindings before freeze()
    {
      const h6m = C.header(6);
      const bHost = C.board("HostMV2", h6m, ["SIG1", "SIG2", "SIG3", "SIG4", "SIG5", "SIG6"], {roles: {1: "a", 2: "b", 3: "c", 4: "d", 5: "e", 6: "f"}});
      const bCard = C.board("CardMV2", h6m, ["SIG1", "SIG2", "SIG3", "SIG4", "SIG5", "SIG6"], {roles: {1: "a", 2: "b", 3: "wrong_eu", 4: "d", 5: "e", 6: "f"}});
      const rHost = D.release(bHost, "A"), rEU = D.release(bCard, "A");
      R.newFrom(bCard, rEU.id, {letter: "B"});
      const cardFaceKey = Object.keys(bCard).find(k => k.startsWith("interface."));
      bCard[cardFaceKey].contacts.find(c => c.terminal === "3").role = "c";
      bCard[cardFaceKey].contacts.find(c => c.terminal === "4").role = "wrong_us";
      const rUS = D.release(bCard, "B");
      const mv = A.project("MultiVarDialog"), mvOwners = [bHost, bCard];
      const mvEdit = op => S.edit(mv, op, load(mv, mvOwners));
      mvEdit({op: "add_board", name: "Host", project: D.about(bHost), pcb: boardOf(bHost).id, revision: rHost, variant: null});
      mvEdit({op: "add_board", name: "Card", project: D.about(bCard), pcb: boardOf(bCard).id, revision: rEU, variant: null});
      const mvHost = idOf(mv, "instance", "Host"), mvCard = idOf(mv, "instance", "Card");
      mvEdit({op: "connect_cable", name: "W1", cable: {kind: "ribbon", ways: 6, pitch: 1.27, supply: "parts", ends: [{along: 0, face: "front", stripe: "first"}, {along: 60, face: "front", stripe: "first"}]},
        plugs: [{on: [mvHost, faceOf(bHost, "J1").id]}, {on: [mvCard, faceOf(bCard, "J1").id]}]});
      const vEU = V.create(mv, {name: "Europe"}).id, vUS = V.create(mv, {name: "US"}).id;
      mvEdit({op: "choose", id: mvCard, variant: vUS, values: {revision: rUS}});
      const mvKids = load(mv, mvOwners);
      const rEUrep = S.report(mv, mvKids, {variant: vEU}), rUSrep = S.report(mv, mvKids, {variant: vUS}), rBase = S.report(mv, mvKids, {variant: null});
      const merged = X.mergeFindings([["Europe", rEUrep.findings, new Map()], ["US", rUSrep.findings, new Map()], ["Base design", rBase.findings, new Map()]]);
      const cwList = merged.filter(x => x.v?.check === "assembly.cable-wiring");
      assert.equal(cwList.length, 2, "mergeFindings preserves both distinct (key, meaning) entries for Europe and US");
      assert.equal(cwList[0].v.key, cwList[1].v.key, "both share identical finding key");
      assert.notEqual(cwList[0].v.meaning, cwList[1].v.meaning, "both preserve distinct meanings");
      const draftCopy = copy(mv);
      for (const {v} of merged) if (v && AF.stopsRelease(v) && !v.final) W.waive(draftCopy, v, {holds: "until-changed", note: "Both EU and US accepted", date: DATE});
      const files = makeDesignFiles(mv)({waivers: draftCopy.waivers});
      const buildArg = [{variant: vEU, quantity: 1}, {variant: vUS, quantity: 1}];
      const frozen = X.freeze(draftCopy, [], {letter: "A", notes: "", files, date: DATE});
      const made = X.release(draftCopy, mvKids, {build: buildArg, date: DATE, overrides: jobOverrides(draftCopy, mvKids, buildArg), frozen});
      X.apply(mv, {...made.edit, waivers: draftCopy.waivers});
      assert.equal(mv.waivers.list.length, 2, "both distinct (key, meaning) waivers applied before freeze");
      assert.equal(Store.matchesDesign(mv, Store.designOf(mv, mv.revisions[0].id)), true, "multi-meaning draft release matchesDesign");
      assert.doesNotThrow(() => Store.checkWorkingRelease(mv), "multi-meaning checkWorkingRelease passes");
    }
    // Waiving the same finding key at distinct places unions places (never clobbering prior variant/module places) and clears stale meaning.
    {
      const du = D.build({harness: false}), pU = copy(du.product), idA = du.instances.cards[0], idB = du.instances.cards[1];
      const fA = {key: "assembly.same-key", check: "assembly.contact-open", domain: "assembly", source: "assembly", severity: "error", text: "Open A", objects: [], places: [{path: idA, id: "c1"}], meaning: "m1"};
      const fB = {key: "assembly.same-key", check: "assembly.contact-open", domain: "assembly", source: "assembly", severity: "error", text: "Open B", objects: [], places: [{path: idB, id: "c1"}], meaning: "m1"};
      W.waive(pU, fA, {note: "Accepted on A"});
      W.waive(pU, fB, {note: "Accepted on A and B"});
      assert.equal(pU.waivers.list.length, 1);
      assert.equal(W.match(pU, [fA]).active.length, 0, "prior place idA remains waived after waiving idB");
      assert.equal(W.match(pU, [fB]).active.length, 0, "new place idB is also waived");
      const fNoMeaning = {key: "assembly.same-key", check: "assembly.contact-open", domain: "assembly", source: "assembly", severity: "error", text: "Open A", objects: [], places: [{path: idA, id: "c1"}]};
      W.waive(pU, fNoMeaning, {note: "Updated without meaning"});
      assert.equal(pU.waivers.list[0].meaning, undefined, "stale meaning is deleted when re-waiving without meaning");
      assert.equal(W.match(pU, [fNoMeaning]).active.length, 0, "updated waiver without meaning holds cleanly");
    }
  }

  console.log("assembly-findings: ok");
});
