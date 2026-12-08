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
for (const m of ["model", "diagnostics", "checks"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const K = WaffleChecks;
const project = {name: "Report", documents: [{id: "b1", kind: "pcb", items: []}, {id: "b2", kind: "pcb", items: []}]};
// Checks that merge (MERGES in checks.js) and ones that do not.
const merged = ["layout.holeToHole", "layout.fab.holeToHole", "layout.silkToMask", "layout.fab.silkPad", "layout.hint.silk", "layout.acuteAngle", "layout.fab.acid", "layout.hint.acuteAngle", "layout.viasUnderSmd", "layout.hint.viaInPad"];
const plain = ["layout.clearance", "layout.width", "layout.unrouted"];
const severities = ["fatal", "error", "warning", "hint"];
const adapt = x => ({...x, objects: x.objects.map(id => ({id, doc: x.doc}))});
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
      lists.set(key, list); K.publish(doc, source, list, adapt, {}, change); changed++;
      steady = rnd(3) > 0;
    }
    else if (op === 1 && lists.has(key)) {
      // The same findings again in a new list, and a list with one finding more.
      const list = rnd(2) ? lists.get(key).slice() : [...lists.get(key), finding(doc, source)];
      lists.set(key, list); K.publish(doc, source, list, adapt);
    } else {
      const list = Array.from({length: rnd(size) + 1}, () => finding(doc, source));
      // One engine's finding twice over (two acid traps on one track): it counts twice.
      if (rnd(3) === 0 && list.length) list.push({...list[0], key: source + ":" + serial++});
      lists.set(key, list); K.publish(doc, source, list, adapt);
    }
    if (!steady && rnd(4)) continue;
    steady = false;
    const report = K.problemReport(project), active = report.active;
    assert.equal(report.total, active.length, "step " + k + ": the count kept equals the merged list's");
    assert.equal(report.bad, active.some(v => v.severity === "fatal" || v.severity === "error"), "step " + k + ": whether any is an error");
    checked++;
  }
}
assert.ok(changed > 50, "lists published as changes: " + changed);
console.log("problem-report-kept: ok (" + checked + " reports, " + changed + " publications as changes)");
