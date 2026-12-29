"use strict";
// The Problems report (WaffleChecks.problemReport) keeps each document's count and whether any finding is
// an error from one publication to the next, at the cost of the layers that published (checks.js
// regroup). Seeded random publications, clears and republications of engines' findings on two documents
// and the project, with findings that merge across engines (the same object under a merged check),
// findings one engine reports twice, waived board findings, findings that merge with nothing, and lists
// published as a change of the one before (publish's change: what went and what came); after
// each, the kept count and error flag must equal those of the merged list made afresh from every finding
// (report.active, which merges the documents' findings when read), on small lists and on lists of
// thousands.
const assert = require("node:assert/strict");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "diagnostics", "drc-findings", "erc-findings", "dfm-findings", "insights-findings", "checks"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const worst = list => ["error", "warning", "hint"].find(w => list.some(v => w === (v.severity === "fatal" ? "error" : v.severity))) || null;
const K = WaffleChecks;
const project = {name: "Report", documents: [{id: "b1", kind: "pcb", items: []}, {id: "b2", kind: "pcb", items: []}]};
// Checks that merge (into, findings.js) and ones that do not.
const merged = ["layout.holeToHole", "layout.fab.holeToHole", "layout.silkToMask", "layout.fab.silkPad", "layout.hint.silk", "layout.acuteAngle", "layout.fab.acid", "layout.hint.acuteAngle", "layout.viasUnderSmd", "layout.hint.viaInPad"];
const plain = ["layout.clearance", "layout.width", "layout.unrouted"];
const severities = ["fatal", "error", "warning", "hint"];
const adapt = x => ({...x, objects: x.objects.map(id => ({id, doc: x.doc}))});
// A board's DRC adapter tallies the findings that merge with no other engine's (WaffleDRCFindings.tally): the report counts
// them without their rows. made: the findings an adapter that tallies was asked for.
const made = new Set();
const boards = Object.fromEntries(["b1", "b2"].map(doc => [doc, Object.assign(x => (made.add(x), adapt(x)), {doc, tally: x => plain.includes(x.check) ? x.severity : null})]));
const adapter = (doc, source) => source.startsWith("drc") && boards[doc] || adapt;
const kind = source => source === "drc-waived" ? {waived: true} : {};
let checked = 0, changed = 0;
for (const [size, steps, seed0] of [[12, 400, 3], [2500, 60, 9]]) {
  let seed = seed0;
  const rnd = k => { seed = seed + 0x6D2B79F5 | 0; let t = Math.imul(seed ^ seed >>> 15, 1 | seed); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return Math.floor(((t ^ t >>> 14) >>> 0) / 4294967296 * k); };
  const pick = list => list[rnd(list.length)];
  for (const doc of ["b1", "b2", "project"]) for (const source of ["drc", "dfm", "insights", "drc-waived", "erc"]) K.clear(doc, source);
  let serial = 0;
  const finding = (doc, source) => {
    // (On the small lists only a merged finding is ever an error.)
    const check = rnd(3) ? pick(merged) : pick(plain), objects = [String(rnd(Math.max(4, size / 4)))];
    const severity = size < 100 && plain.includes(check) ? pick(["warning", "hint"]) : pick(severities);
    return {key: source + ":" + serial++, check, doc: doc === "project" ? pick(["b1", "b2"]) : doc, source, severity, domain: "layout", text: "x", at: [], objects};
  };
  const lists = new Map();
  let steady = false;
  for (let k = 0; k < steps; k++) {
    const op = rnd(6), doc = op >= 4 && rnd(8) ? "b1" : pick(["b1", "b2", "project"]), source = op >= 4 && rnd(8) ? "insights" : pick(["drc", "dfm", "insights", "drc-waived", "erc"]), key = doc + "|" + source;
    if (op === 0) { K.clear(doc, source); lists.delete(key); }
    else if (op >= 4 && lists.has(key)) {
      // A list published as a change of the one before (as Insights publishes a pass): some go, some come,
      // what it says went includes findings it never had, and what came includes one it had. Now and then
      // the change names another list than the one published before, and the report reads the list whole.
      const was = lists.get(key), gone = was.filter(() => rnd(5) === 0), fresh = Array.from({length: rnd(4)}, () => finding(doc, source));
      const list = was.filter(x => !gone.includes(x)).concat(fresh);
      const kept = list.find(x => was.includes(x));
      const change = rnd(8) ? {from: was, gone: [...gone, finding(doc, source)], added: kept ? [...fresh, kept] : fresh} : {from: list.slice(), gone: [], added: []};
      lists.set(key, list); K.publish(doc, source, list, adapter(doc, source), kind(source), change); changed++;
      steady = rnd(3) > 0;
    }
    else if (op === 1 && lists.has(key)) {
      // The same findings again in a new list, and a list with one finding more.
      const list = rnd(2) ? lists.get(key).slice() : [...lists.get(key), finding(doc, source)];
      lists.set(key, list); K.publish(doc, source, list, adapter(doc, source), kind(source));
    } else {
      const list = Array.from({length: rnd(size) + 1}, () => finding(doc, source));
      // One engine's finding twice over (two acid traps on one track): it counts twice.
      if (rnd(3) === 0 && list.length) list.push({...list[0], key: source + ":" + serial++});
      lists.set(key, list); K.publish(doc, source, list, adapter(doc, source), kind(source));
    }
    if (!steady && rnd(4)) continue;
    steady = false;
    made.clear();
    const report = K.problemReport(project);
    const {total, worst: shown} = report;
    assert.ok([...made].every(x => !plain.includes(x.check)), "step " + k + ": a finding that is only counted has no row");
    const active = report.active;
    assert.deepEqual([report.total, report.worst], [total, shown]);
    assert.equal(report.total, active.length, "step " + k + ": the count kept equals the merged list's");
    assert.equal(report.worst, worst(active), "step " + k + ": the worst severity among them");
    checked++;
  }
}
// A hint is shadowed by what a board's findings report about its object, read from the ones that merge alone.
{
  for (const doc of ["b1", "b2", "project"]) K.clear(doc);
  const real = Object.assign(x => (made.add(x), WaffleDRCFindings.fromDRC(x, "b1")), {doc: "b1", tally: WaffleDRCFindings.tally});
  const found = [{type: "clearance", id: "c", otherId: "d", at: [0, 0]}, {type: "silkToMask", id: "s", at: [1, 1]}, {type: "unrouted", id: "u"}, {type: "width", id: "w", warning: true}];
  assert.deepEqual(found.map(WaffleDRCFindings.tally), ["error", null, "warning", "warning"]);
  assert.deepEqual(found.map(x => WaffleDRCFindings.fromDRC(x, "b1").severity), ["error", "error", "warning", "warning"]);
  made.clear();
  K.publish("b1", "drc", found, real);
  const hint = id => ({check: "layout.hint.silk", source: "insights", domain: "layout", doc: "b1", objects: [{doc: "b1", id}], at: []});
  assert.deepEqual([K.shadowed(hint("s")), K.shadowed(hint("c"))], [true, false]);
  assert.equal(K.problemReport(project).total, 4);
  assert.deepEqual([...made], [found[1]], "only the finding that merges was given a row");
  assert.equal(K.problemReport(project).active.length, 4);
}
assert.ok(changed > 50, "lists published as changes: " + changed);
console.log("problem-report-kept: ok (" + checked + " reports, " + changed + " publications as changes)");
