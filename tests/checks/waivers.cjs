"use strict";
// Waivers v2 (app/kernel/findings/waivers.js):
//   - while-not-worse: a measured waiver holds after a nudge that is no worse and turns stale when worse;
//   - until-changed (every waiver made before v2) turns stale when an object changes; always holds while
//     the objects exist; deleted objects make any waiver stale; nothing is removed except on request;
//   - Keep re-baselines a stale waiver; Remove Stale removes only stale ones;
//   - schematic (ERC) waivers live in project.waivers v1, board ones in doc.drcWaivers, insight
//     dismissals are read through the same records(); waivers survive validation and save;
//   - diffs: added, removed, changed and stale waivers in the "waivers" category.
// Run: scripts/test-jsc.sh waivers   (or node tests/checks/waivers.cjs)
const assert = require("node:assert/strict");
for (const m of ["model", "parts", "sch-objects", "hierarchy", "net-ties", "messages", "erc", "eco", "insights", "erc-findings", "dfm-findings", "insights-findings", "checks", "waivers", "drc-waivers", "diff"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const W = WaffleWaivers, K = WaffleChecks, A = Waffle, DW = WaffleDRCWaivers;
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };
const clone = v => JSON.parse(JSON.stringify(v));
function fixture() {
  const p = A.project("Waivers"), board = A.sheet("pcb", "Board"), sheet = A.sheet("schematic", "Sheet");
  board.items.push({id: "t1", kind: "track", layer: "Top", net: "A", width: .2, points: [[0, 0], [5, 0]]}, {id: "v1", kind: "via", x: 5, y: .3, diameter: .6, drill: .3, layer: "Multi", net: "B"});
  sheet.items.push({id: "u1", kind: "netlabel", x: 0, y: 0, text: "N1"});
  p.documents = [sheet, board];
  p.library = [{id: "x", name: "X", prefix: "U", symbol: {shapes: [], pins: [{number: "1", name: "1", x: 0, y: 0}]}}, {id: "y", name: "Y", prefix: "U", symbol: {shapes: [], pins: []}}];
  return {p, board, sheet};
}
const clearance = (actual, board, required = .2) => WaffleDRCFindings.fromDRC({type: "clearance", ruleId: "r1", ruleName: "Clearance", id: "t1", otherId: "v1", title: "Track ↔ Via", at: [5, 0], actual, required, limit: "min"}, board);

test("while-not-worse holds after a nudge that is no worse and turns stale when worse", () => {
  const {p, board} = fixture();
  const w = W.waive(p, clearance(.186, board), {note: "checked with the fab", author: "Reviewer"});
  assert.equal(w.holds, "while-not-worse"); assert.deepEqual(w.measure, {actual: .186, required: .2, limit: "min", unit: "mm"});
  assert.deepEqual([w.check, w.rule, w.objects, w.key], ["layout.clearance", "Clearance", ["t1", "v1"], clearance(.186, board).key]);
  board.items[1].x = 5.004;
  let m = W.match(p, [clearance(.19, board)]);
  assert.equal(m.waived.length, 1, "0.19 mm after a nudge: no worse, still waived");
  assert.equal(m.states.get(w.id), "holds");
  m = W.match(p, [clearance(.15, board)]);
  assert.deepEqual([m.active.length, m.stale.map(r => r.id)], [1, [w.id]], "0.15 mm is worse: the violation shows and the waiver is stale");
  assert.ok(board.drcWaivers.some(x => x.id === w.id), "a stale waiver is never removed behind the user's back");
  assert.equal(W.match(p, []).states.get(w.id), "unused", "a fixed violation leaves the waiver unused, not stale");
  // Keep: re-baselined at today's value.
  W.keep(p, w.id, clearance(.15, board));
  assert.equal(W.match(p, [clearance(.15, board)]).waived.length, 1);
  assert.equal(W.match(p, [clearance(.14, board)]).stale.length, 1);
});

test("while-not-worse goes stale when the requirement tightens; a clipped value also needs unchanged objects", () => {
  const {p, board} = fixture();
  const ml = (required, actual = 48) => WaffleDRCFindings.fromDRC({type: "matchedLengths", ruleName: "DDR", id: "t1", actual, required, limit: "min", title: "Net A against longest"}, board);
  W.waive(p, ml(49), {note: "ok"});
  assert.equal(W.match(p, [ml(49)]).waived.length, 1);
  assert.equal(W.match(p, [ml(59)]).waived.length, 0, "the longest net grew: 11 mm short instead of 1");
  assert.equal(W.match(p, [ml(48.5, 47.6)]).waived.length, 1, "a looser target with the same shortfall still holds");
  const c = r => clearance(.186, board, r);
  W.waive(p, c(.2), {});
  assert.equal(W.match(p, [c(.3)]).waived.length, 0, "a clearance rule tightened from 0.2 to 0.3 mm");
  const ring = WaffleDRCFindings.fromDRC({type: "annularRing", ruleName: "Ring", id: "v1", actual: 0, required: .1, limit: "min", title: "Via"}, board);
  W.waive(p, ring, {});
  assert.equal(W.match(p, [ring]).waived.length, 1);
  board.items[1].drill = .5; // the ring is gone further, but DRC still says 0
  assert.equal(W.match(p, [ring]).waived.length, 0, "a value clipped at 0 cannot show it got worse: the objects must be unchanged");
  // A problem gone from a document that was fully checked: stale (to review), not silently unused.
  const m = W.match(p, [], {complete: () => true});
  assert.ok(m.stale.length >= 3);
});

test("until-changed, always, deleted objects and Remove Stale", () => {
  const {p, board} = fixture();
  const u = W.waive(p, clearance(.1, board), {holds: "until-changed"});
  board.items[1].x = 5.004;
  assert.deepEqual(W.match(p, [clearance(.1, board)]).stale.map(r => r.id), [u.id], "until-changed: an object changed");
  W.waive(p, clearance(.1, board), {holds: "always"});
  assert.equal(board.drcWaivers.length, 1, "waiving the same violation again updates the one record");
  assert.equal(board.drcWaivers[0].holds, "always");
  assert.equal(W.match(p, [clearance(.01, board)]).waived.length, 1, "always: holds whatever the value");
  board.items = board.items.filter(i => i.id !== "v1");
  assert.equal(W.match(p, [clearance(.01, board)]).stale.length, 1, "a deleted object makes any waiver stale");
  assert.equal(W.removeStale(p, []), 1); assert.equal(board.drcWaivers, undefined);
});

test("schematic waivers live in project.waivers; insight dismissals read through the same records", () => {
  const {p, sheet} = fixture();
  const m = {class: "Warning", check: "unconnectedPins", text: "Unconnected pin U1-1", documentId: sheet.id, objectId: "u1", point: [0, 0]};
  const v = WaffleERCFindings.fromERC(m), w = W.waive(p, v, {note: "test point"});
  assert.equal(p.waivers.version, 1); assert.equal(p.waivers.list[0].key, v.key); assert.equal(w.holds, "until-changed");
  assert.equal(W.match(p, [v]).waived.length, 1);
  sheet.items[0].x = 40;
  assert.equal(W.match(p, [v]).waived.length, 1, "moving the object keeps an ERC waiver (only what ERC reads counts)");
  sheet.items[0].text = "N2";
  assert.equal(W.match(p, [v]).stale.length, 1, "changing what ERC reads (its text) makes it stale");
  p.insights = {version: 1, dismissed: {"neck:abc": {check: "neck", doc: "b", objects: ["t1"], sig: "s", date: "2026-11-20", note: "ok"}}, muted: {}};
  const recs = W.records(p);
  assert.deepEqual(recs.map(r => r.store).sort(), ["insights", "project"]);
  assert.equal(recs.find(r => r.store === "insights").note, "ok");
  assert.equal(W.remove(p, ["neck:abc", w.id]), 2);
  assert.equal(p.waivers, undefined); assert.deepEqual(p.insights.dismissed, {});
});

test("waivers survive validation and save; malformed records are ignored", () => {
  const {p, board} = fixture();
  board.drcWaivers = [{id: "bad", rule: "Clearance", objects: ["t1"]}];
  assert.equal(W.records(p, board).length, 0, "a record without key, check and geometry is not a waiver");
  board.drcWaivers = [];
  W.waive(p, clearance(.12, board), {note: "new"});
  W.waive(p, WaffleERCFindings.fromERC({class: "Warning", check: "unconnectedPins", text: "Unconnected pin U1-1", documentId: p.documents[0].id, objectId: "u1"}), {});
  const saved = require("../support/native-cad.cjs").nativeRoundTrip(A.validate(clone(p)));
  assert.equal(saved.waivers.list.length, 1); assert.equal(saved.documents[1].drcWaivers[0].holds, "while-not-worse");
  assert.equal(saved.documents[1].drcWaivers[0].key, clearance(.12, board).key);
  // A newer store version is read as far as it matches and left as it is.
  p.waivers.version = 2; p.waivers.extra = {x: 1};
  assert.equal(W.records(p).filter(r => r.store === "project").length, 1);
  assert.deepEqual(p.waivers.extra, {x: 1});
});

test("merged problems are waived as the engine's own finding", () => {
  const {p, board} = fixture();
  const drc = WaffleDRCFindings.fromDRC({type: "annularRing", ruleName: "Ring", id: "v1", actual: .05, required: .1, limit: "min", title: "Via"}, board);
  const dfm = WaffleDFMFindings.fromDFM({check: "ring", level: "error", title: "Annular ring", text: "below 0.13", id: "v1", actual: .05, required: .13}, board, "jlc");
  const [merged] = WaffleFindings.merge([drc, dfm]);
  const w = W.waive(p, merged, {note: "fab ok"});
  assert.deepEqual([w.check, w.key], ["layout.fab.ring", dfm.key], "the fab's finding won: it is waived as the fab's own finding");
  assert.equal(W.match(p, WaffleFindings.merge([drc, dfm])).waived.length, 1);
  assert.equal(W.match(p, WaffleFindings.merge([drc, {...dfm, measure: {...dfm.measure, required: .09}}].map(x => x.key ? x : x))).waived.length, 1, "it holds while the rule is stricter too (the other member's key)");
});

test("diffs: muting a hint check is a waiver change", () => {
  const a = A.project("P"), b = clone(a);
  a.insights = {version: 1, dismissed: {}, muted: {}};
  b.insights = {version: 1, dismissed: {}, muted: {decoupling: {date: "2026-11-20"}}};
  const c = WaffleDiff.compare(a, clone(b)).changes.filter(x => x.category === "waivers");
  assert.equal(c.length, 1); assert.match(c[0].text, /Waiver added: All “decoupling” hints/);
});

test("diffs: waivers added, removed, changed and stale", () => {
  const {p, board} = fixture(), before = clone(p);
  W.waive(p, clearance(.15, board), {note: "first", author: "A"});
  let changes = WaffleDiff.compare(before, p).changes.filter(c => c.category === "waivers");
  assert.deepEqual(changes.map(c => c.kind), ["waiver.added"]); assert.match(changes[0].text, /first · A/); assert.equal(changes[0].severity, "electrical");
  assert.ok(!WaffleDiff.compare(before, p).changes.some(c => c.kind === "document.setting" && c.fields.includes("drcWaivers")), "no raw field diff");
  const mid = clone(p);
  board.drcWaivers[0].note = "second";
  W.waive(p, WaffleERCFindings.fromERC({class: "Warning", check: "unconnectedPins", text: "Unconnected pin U1-1", documentId: p.documents[0].id, objectId: "u1"}), {holds: "until-changed"});
  p.documents[0].items[0].text = "N9";
  changes = WaffleDiff.compare(mid, p).changes.filter(c => c.category === "waivers");
  assert.deepEqual(changes.map(c => c.kind).sort(), ["waiver.added", "waiver.changed", "waiver.stale"]);
  board.drcWaivers = [];
  assert.deepEqual(WaffleDiff.compare(mid, p).changes.filter(c => c.category === "waivers").map(c => c.kind).sort(), ["waiver.added", "waiver.removed", "waiver.stale"]);
});

test("waiver item lookup invalidates when journal item versions advance and without journal", () => {
  const {p, board} = fixture();
  W.waive(p, clearance(.15, board), {holds: "until-changed", note: "track"});
  const orig = board.items.find(i => i.id === "t1");
  const idx = board.items.indexOf(orig);
  // 1. Without WaffleJournal loaded: replacing an item in place (same array length) still invalidates lookup.
  assert.equal(W.match(p, [clearance(.15, board)]).waived.length, 1);
  board.items[idx] = {...orig, width: orig.width + 0.2};
  assert.equal(W.match(p, [clearance(.15, board)]).waived.length, 0, "waiver goes stale without journal on same-length item replacement");
  board.items[idx] = orig;
  // 2. With WaffleJournal loaded: cache tracks journal documentVersions(d).items.
  const {appFile} = require("../support/app-source-paths.cjs");
  for (const n of ["journal", "undo-store"]) require(appFile(n + ".js"));
  const J = globalThis.WaffleJournal, U = globalThis.WaffleUndoStore;
  U.reset(); U.mark(p);
  assert.equal(W.match(p, [clearance(.15, board)]).waived.length, 1);
  board.items[idx] = {...orig, width: orig.width + 0.2};
  J.record(p, {doc: board, items: [board.items[idx]]});
  assert.equal(W.match(p, [clearance(.15, board)]).waived.length, 0, "waiver goes stale after journal item version advances");
  // 3. After U.reset() + in-place item swap + U.mark(p), v.items resets to 0 but v.floor advances -> cache must invalidate.
  U.reset();
  board.items[idx] = orig;
  U.mark(p);
  assert.equal(W.match(p, [clearance(.15, board)]).waived.length, 1);
  U.reset();
  board.items[idx] = {...orig, width: orig.width + 0.3};
  U.mark(p);
  assert.equal(W.match(p, [clearance(.15, board)]).waived.length, 0, "waiver cache invalidates across reset when floor advances");
  U.reset();
});

test("assembly waivers: places, final refusal, note required, meaning/always, multi-meaning, folded subset, child carried, keep/diff/remove", () => {
  const p = {id: "p1", name: "Prod", documents: [], library: [], variants: [{id: "v-eu", name: "Europe"}, {id: "v-us", name: "US"}],
    "assembly.m1": {type: "instance"}, "assembly.m2": {type: "instance"}, "assembly.m3": {type: "instance"}, "assembly.m4": {type: "instance"},
    "assembly.mate1": {type: "mate"}, "interface.f1": {name: "J1"}};
  const mk = (overrides = {}) => WaffleFindings.make({
    key: "assembly.boards-close:1111111111111111", check: "assembly.boards-close", source: "assembly",
    severity: "warning", domain: "assembly", doc: null, objects: [], text: "Boards close",
    places: [{path: "m1", id: "u1"}, {path: "m2", id: "u2"}],
    measure: {actual: 0.4, required: 1, limit: "min", unit: "mm"}, ...overrides
  }, {});

  // Final findings and empty notes are refused for assembly domain only.
  assert.throws(() => W.waive(p, mk({final: true}), {note: "try"}), /cannot be waived\. Correct it/);
  assert.throws(() => W.waive(p, mk(), {note: "   "}), /Enter a reason/);

  // Stored with objects: [] + places; while-not-worse nudges better -> holds, worse -> stale; always ignores meaning.
  const wClose = W.waive(p, mk(), {note: "fixture verified"});
  assert.deepEqual(wClose.objects, []);
  assert.deepEqual(wClose.places, [{path: "m1", id: "u1"}, {path: "m2", id: "u2"}]);
  assert.equal(W.match(p, [mk({measure: {actual: 0.45, required: 1, limit: "min", unit: "mm"}})]).waived.length, 1, "farther apart holds");
  assert.equal(W.match(p, [mk({measure: {actual: 0.35, required: 1, limit: "min", unit: "mm"}})]).stale.length, 1, "closer turns stale");
  assert.equal(W.match(p, [mk({measure: {actual: 0.4, required: 1.5, limit: "min", unit: "mm"}})]).stale.length, 1, "tighter rule turns stale");

  // Variant anchor (path: "") validates against project.variants.
  const vSame = mk({key: "assembly.variant-same:222", check: "assembly.variant-same", measure: null, places: [{path: "", id: "v-eu"}], meaning: "{\"v\":\"v-eu\"}"});
  const wVar = W.waive(p, vSame, {note: "intentional"});
  assert.equal(W.match(p, [vSame]).waived.length, 1);
  p.variants = [{id: "v-us", name: "US"}];
  assert.equal(W.match(p, [vSame]).stale.length, 1, "deleted variant turns waiver stale");
  p.variants = [{id: "v-eu", name: "Europe"}, {id: "v-us", name: "US"}];

  // holds: "always" ignores meaning changes.
  const vMean = mk({key: "assembly.contact-open:333", check: "assembly.contact-open", measure: null, places: [{path: "", id: "mate1"}], meaning: "{\"reason\":\"mask\"}"});
  W.waive(p, vMean, {note: "accept", holds: "until-changed"});
  assert.equal(W.match(p, [mk({key: "assembly.contact-open:333", check: "assembly.contact-open", measure: null, places: [{path: "", id: "mate1"}], meaning: "{\"reason\":\"unfitted\"}"})]).stale.length, 1, "meaning change turns until-changed stale");
  W.waive(p, vMean, {note: "always ok", holds: "always"});
  assert.equal(W.match(p, [mk({key: "assembly.contact-open:333", check: "assembly.contact-open", measure: null, places: [{path: "", id: "mate1"}], meaning: "{\"reason\":\"unfitted\"}"})]).waived.length, 1, "always ignores meaning change");

  // Multiple entries for same key with distinct meanings coexist cleanly (Europe vs US).
  const vEu = mk({key: "assembly.cable-wiring:444", check: "assembly.cable-wiring", measure: null, places: [{path: "", id: "mate1"}], meaning: "{\"var\":\"eu\"}"});
  const vUs = mk({key: "assembly.cable-wiring:444", check: "assembly.cable-wiring", measure: null, places: [{path: "", id: "mate1"}], meaning: "{\"var\":\"us\"}"});
  const wEu = W.waive(p, vEu, {note: "EU ok"});
  const wUs = W.waive(p, vUs, {note: "US ok"});
  assert.notEqual(wEu.id, wUs.id, "distinct meanings create separate waivers under same key");
  const mEu = W.match(p, [vEu]), mUs = W.match(p, [vUs]);
  assert.equal(mEu.waived.length, 1); assert.equal(mEu.stale.length, 0); assert.equal(mEu.states.get(wUs.id), "unused");
  assert.equal(mUs.waived.length, 1); assert.equal(mUs.stale.length, 0); assert.equal(mUs.states.get(wEu.id), "unused");

  // Folded module finding: subset holds (Demo 3 <= Base 4), 5th copy stale, deleting Mod1 or Mod2 symmetric, keep() updates places or refuses deleted place.
  const foldPlaces = ids => ids.map(id => ({path: id, id: "sub-src"}));
  const vFold4 = mk({key: "assembly.child-obsolete:555", check: "assembly.child-obsolete", measure: null, places: foldPlaces(["m1", "m2", "m3", "m4"]), meaning: "{\"root\":\"aaa\"}"});
  const wFold = W.waive(p, vFold4, {note: "4 copies accepted"});
  assert.equal(W.match(p, [mk({key: "assembly.child-obsolete:555", check: "assembly.child-obsolete", measure: null, places: foldPlaces(["m1", "m3", "m4"]), meaning: "{\"root\":\"aaa\"}"})]).waived.length, 1, "Demo subset holds");
  p["assembly.m5"] = {type: "instance"};
  const vFold5 = mk({key: "assembly.child-obsolete:555", check: "assembly.child-obsolete", measure: null, places: foldPlaces(["m1", "m2", "m3", "m4", "m5"]), meaning: "{\"root\":\"aaa\"}"});
  assert.equal(W.match(p, [vFold5]).stale.length, 1, "5th copy turns waiver stale");
  const beforeKeep = clone(p);
  W.keep(p, wFold.id, vFold5);
  assert.equal(W.match(p, [vFold5]).waived.length, 1, "keep() updates places to cover 5th copy");
  assert.ok(W.diff(beforeKeep, p).some(d => d.kind === "changed" && d.fields.includes("baseline")), "diff() detects places baseline change");
  delete p["assembly.m2"];
  assert.equal(W.match(p, [vFold4]).states.get(wFold.id), "stale", "deleting Mod2 turns folded waiver stale");
  assert.equal(W.match(p, [vFold4]).states.get(wClose.id), "stale", "deleting Mod2 also turns boards-close waiver stale");
  assert.throws(() => W.keep(p, wFold.id), /boards or connections were removed/);
  p["assembly.m2"] = {type: "instance"};

  // Child-module carried waiver waives without writing into parent.waivers.
  const vCarried = mk({key: "assembly.supply:666", check: "assembly.supply", measure: null, places: [{path: "m1", id: "mateX"}], carried: {id: "cw-1", note: "waived in module", holds: "until-changed", from: "Sensor Rev A"}});
  const beforeCount = p.waivers.list.length;
  const mCar = W.match(p, [vCarried]);
  assert.equal(mCar.active.length, 0);
  assert.equal(mCar.waived.length, 1);
  assert.equal(mCar.waived[0].record.store, "child");
  assert.equal(mCar.waived[0].record.from, "Sensor Rev A");
  assert.equal(p.waivers.list.length, beforeCount, "carried waiver is never copied into parent");

  // Removing all project waivers deletes project.waivers.
  W.remove(p, W.records(p).map(r => r.id));
  assert.equal(p.waivers, undefined, "empty project.waivers is deleted");
});

test("re-waiving a non-assembly calculation finding with updated meaning updates in place without permanent stale waiver", () => {
  const {p, sheet} = fixture();
  const calc = meaning => WaffleFindings.make({
    key: "schematic.calculation:calc-r1", check: "schematic.calculation", source: "erc",
    severity: "warning", domain: "schematic", doc: sheet.id,
    objects: [{doc: sheet.id, id: "u1"}], at: [], text: "Calculation " + meaning,
    origin: {kind: "calculation"}
  }, {meaning});
  const v1 = calc("R=1k"), v2 = calc("R=2k");
  const w1 = W.waive(p, v1, {note: "first"});
  assert.equal(p.waivers.list.length, 1);
  assert.equal(W.match(p, [v2], {complete: () => true}).stale.length, 1, "changed calculation meaning turns waiver stale");
  const w2 = W.waive(p, v2, {note: "second"});
  assert.equal(w2.id, w1.id, "non-assembly calculation re-waive updates existing waiver in place");
  assert.equal(p.waivers.list.length, 1, "no duplicate waiver appended for non-assembly calculation finding");
  const m = W.match(p, [v2], {complete: () => true});
  assert.equal(m.waived.length, 1);
  assert.equal(m.stale.length, 0, "no permanent stale waiver remains after re-waiving");
});

console.log(passed + " waivers tests passed");
