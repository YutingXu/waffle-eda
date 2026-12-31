"use strict";
// The findings service (app/kernel/findings/findings.js) with no shell loaded: who may register, one run of engines it
// has never heard of, and merging; and DRC's keys (app/packages/drc/drc-findings.js), which are saved with waivers.
// Run: node tests/checks/findings.cjs
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["uuid-v7", "model", "kernel/findings/findings", "waivers"]) require(appFile(m + ".js"));
const F = WaffleFindings, W = WaffleWaivers;
const finding = source => (x, doc) => F.make({key: F.keyOf(x.check, "", [x.id]), check: x.check, source, severity: x.severity || "error", domain: "layout",
  doc: doc.id ?? null, objects: [{doc: doc.id ?? null, id: x.id}], text: x.text || x.check, origin: x.origin}, x);
const engine = (id, checks, o = {}) => ({id, checks, reads: ["pcb"], finding: finding(id), ...o});

// ---- who may register
F.provide(engine("size", [{id: "layout.size"}], {order: 2, label: "Size", run: (c, d) => ({raw: d.items.map(i => ({check: "layout.size", id: i.id}))})}));
assert.throws(() => F.provide(engine("size", [])), /Two check engines are called size/);
assert.throws(() => F.provide(engine("other", [{id: "layout.size"}])), /Two engines report the check layout\.size: size and other/);
assert.throws(() => F.provide({id: "none"}), /needs an id and finding/);
assert.throws(() => F.provide(engine("other", [{id: "layout.new", into: "layout.size"}, {id: "layout.size"}])), /Two engines report the check layout\.size/);
assert.throws(() => F.provide(engine("other", [{id: "layout.new"}, {id: "layout.new"}])), /Two engines report the check layout\.new: other and other/);
for (const o of [{reads: undefined}, {reads: []}, {reads: ["board"]}, {per: "sheet"}])
  assert.throws(() => F.provide(engine("other", [{id: "layout.new"}], {run: () => null, ...o})), /other needs the kinds of document it reads/, "one that run() could never call");
assert.deepEqual([F.engine("other"), F.check("layout.new"), F.mergesOf("layout.size")], [null, null, undefined], "an engine that is refused leaves nothing behind");
assert.equal(F.check("layout.size").source, "size");

// ---- a list that grows after the engine registered, and titles
const names = ["layout.fit"];
F.provide(engine("fit", () => names.map(id => ({id, ...(id === "layout.fit" ? {into: "layout.size"} : {})})), {order: 1, grows: /^layout\./, title: rest => rest === "late" ? "Came late" : "", label: "Fit",
  run: (c, d) => c.request.quick ? null : d.name === "bad" ? (() => { throw Error("no fit"); })() : {raw: [{check: "layout.fit", id: "a", severity: "warning"}], notes: [d.name + " fitted"]}}));
assert.equal(F.check("layout.late"), null);
names.push("layout.late", "not a check id", "layout.size");
assert.deepEqual([F.title("layout.late"), F.title("layout.size"), F.title("layout.unknown")], ["Came late", "size", "layout.unknown"]);
assert.deepEqual(F.checks({source: "fit"}).map(c => c.id), ["layout.fit", "layout.late"], "another engine's check and a malformed id stay out");

// ---- one run: in the engines' order, document by document, a failure said and the rest kept
const board = (id, ...ids) => ({id, kind: "pcb", name: id, items: ids.map(id => ({id}))});
const good = board("good", "a", "b"), bad = board("bad", "a"), p = {documents: [good, bad], library: []}, all = {documents: p.documents, domains: ["schematic", "layout"], whole: true};
const got = F.run(p, all);
assert.deepEqual(got.list.map(v => [v.doc, v.check, v.objects[0].id]), [["good", "layout.fit", "a"], ["good", "layout.size", "a"], ["good", "layout.size", "b"], ["bad", "layout.size", "a"]]);
assert.deepEqual([got.notes, [...got.engines], [...got.documents]], [["good fitted", "bad: Fit: no fit"], ["fit", "size"], [good, bad]]);
assert.deepEqual([...F.run(p, {...all, quick: true}).engines], ["size"]);
assert.equal(F.run(p, {...all, domains: ["schematic"]}).list.length, 0, "a board is read only for the layout domain");
const two = {documents: [board("one", "a"), board("two", "a")], library: []};
assert.deepEqual(F.run(two, {...all, documents: two.documents}).list.map(v => v.doc + " " + v.check), ["one layout.fit", "one layout.size", "two layout.fit", "two layout.size"], "engines that read the same documents take turns on each");
const whole = [];
F.provide(engine("strict", [{id: "layout.strict"}], {order: 3, per: "project", finding: (x, doc) => (whole.push(doc), null),
  run({request}, docs) { if (request.strict) throw Error("cannot check"); return request.every ? {raw: docs} : null; }}));
assert.throws(() => F.run(p, {...all, strict: true}), /cannot check/, "an engine without a label ends the run");
assert.ok(F.run(p, {...all, every: true}).engines.has("strict"));
assert.deepEqual(whole, [null, null], "a finding of an engine that reads every document comes with none");

// ---- one finding per question: the stricter one, which answers to both keys
const merged = F.merge(got.list);
assert.deepEqual(merged.map(v => [v.doc, v.check, v.source, v.merged || null]), [["good", "layout.size", "size", ["layout.fit"]], ["good", "layout.size", "size", null], ["bad", "layout.size", "size", null]]);
assert.ok(merged[0].keys.includes(got.list[0].key));
assert.deepEqual([F.mergedId("layout.fit"), F.mergesOf("layout.size"), F.mergesOf("layout.late")], ["layout.size", ["layout.fit"], undefined]);
assert.ok(F.takes(["layout.fit"], "layout.size") && F.takes(["layout"], "layout.size") && F.takes([], "layout.size") && !F.takes(["layout.late"], "layout.size"));

// ---- an engine that keeps what is accepted itself
const own = [];
F.provide(engine("diary", [{id: "layout.diary"}], {waive: (project, v, o) => (own.push([v.raw.id, o.note]), "mine")}));
assert.deepEqual(W.waive(p, finding("diary")({check: "layout.diary", id: "a"}, good), {note: "fine"}), {id: "mine", store: "diary"});
assert.deepEqual([own, good.drcWaivers], [[["a", "fine"]], undefined]);
assert.throws(() => W.waive(p, {type: "width", id: "a"}), /cannot be waived/, "a violation that is not a finding is refused");

// ---- DRC's keys are the same with and without the shell: they are saved with waivers
require(appFile("drc-waivers.js"));
assert.equal(globalThis.WaffleChecks, undefined);
const keys = {
  acuteAngle: [{id: "t1", otherId: "t2", at: [1, 2]}, "layout.acuteAngle:a2b362711401e7eb"],
  viasUnderSmd: [{id: "t1", otherId: "t2", at: [1, 2], otherAt: [3, 4], subject: {pad: "1"}}, "layout.viasUnderSmd:59b238f8b50fb1f2"],
  clearance: [{id: "t2", otherId: "t1", at: [1, 2]}, "layout.clearance:8a250bcafd548738"], // (whichever object is named first)
  short: [{id: "t1", otherId: "t2", subject: {nets: ["A", "B"], island: ["t1", "t2"]}}, "layout.short:1ba744dd73c0ef21"],
  annularRing: [{id: "t1", subject: {padKey: "p1", padFallback: "f"}, actual: .1, required: .2}, "layout.annularRing:ee9030eb4d800f13"]};
for (const [type, [x, key]] of Object.entries(keys)) {
  const doc = board("b", "t1", "t2"), v = {type, ruleName: "R", title: "x", ...x};
  assert.equal(WaffleDRCWaivers.add(doc, v).key, key, type);
  assert.equal(WaffleDRCWaivers.split(doc, [{...v}]).waived.length, 1, type + " is waived without the shell, as in run_drc");
}

// ---- assembly.* namespace, applies() + domains filtering, documents: [], and placeId in groupOf
{
  assert.throws(() => F.provide({id: "bad-asm", checks: [{id: "assembly.x"}], per: "document", applies: () => true, domains: ["assembly"], finding: () => null, run: () => null}), /needs the kinds of document/);
  assert.throws(() => F.provide({id: "bad-asm2", checks: [{id: "assembly.x"}], per: "project", applies: () => true, finding: () => null, run: () => null}), /needs the kinds of document/);
  let asmCalls = 0;
  F.provide({
    id: "asm-test",
    checks: [{id: "assembly.demo", title: "Assembly demo"}],
    per: "project",
    domains: ["assembly"],
    applies: proj => Object.keys(proj || {}).some(k => k.startsWith("assembly.")),
    finding: x => F.make({key: F.keyRaw("assembly.demo", "", x.id), check: "assembly.demo", source: "asm-test", severity: "error", domain: "assembly", doc: null, objects: [{doc: null, path: x.path, id: x.id}], text: x.text, places: x.places}, x),
    run: ({project}) => { asmCalls++; return {raw: [{id: "c1", path: "inst-1", text: "Demo fault", places: [{path: "inst-1", id: "c1"}]}], notChecked: ["placement and clearance"]}; }
  });
  const plainProj = {documents: [], library: []};
  const prodProj = {documents: [], library: [], "assembly.inst-1": {format: "waffle-assembly-1", type: "instance"}};
  assert.equal(F.run(plainProj, {documents: [], domains: ["schematic", "layout", "assembly"], whole: true}).list.length, 0);
  assert.equal(asmCalls, 0, "applies() false: engine does not run");
  assert.equal(F.run(prodProj, {documents: [], domains: ["schematic", "layout"], whole: true}).list.length, 0, "request.domains enforced on applies() engines");
  assert.equal(asmCalls, 0, "does not leak into schematic/layout runs");
  const asmRun = F.run(prodProj, {documents: [], domains: ["assembly"], whole: true});
  assert.equal(asmCalls, 1);
  assert.equal(asmRun.list.length, 1);
  assert.equal(asmRun.list[0].doc, null);
  assert.deepEqual(asmRun.notChecked, ["placement and clearance"]);
  // placeId distinguishes same object id at different paths while leaving non-path group keys untouched.
  const vNoPath = F.make({key: "k", check: "layout.size", source: "size", severity: "error", domain: "layout", doc: "b1", objects: [{doc: "b1", id: "pad1"}], text: "t"}, {});
  const vPathA = F.make({key: "ka", check: "layout.size", source: "size", severity: "error", domain: "layout", doc: null, objects: [{doc: null, path: "m1", id: "pad1"}], text: "t"}, {});
  const vPathB = F.make({key: "kb", check: "layout.size", source: "size", severity: "error", domain: "layout", doc: null, objects: [{doc: null, path: "m2", id: "pad1"}], text: "t"}, {});
  assert.equal(F.groupKeyOf(vNoPath, "layout.size"), "layout.size\u0001b1\u0001pad1\u0001");
  assert.notEqual(F.groupKeyOf(vPathA, "layout.size"), F.groupKeyOf(vPathB, "layout.size"));
}
console.log("findings: registration, one run, merging, own stores and saved keys");
