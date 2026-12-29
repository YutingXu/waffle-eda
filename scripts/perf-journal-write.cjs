"use strict";
// What recording one edit in the change journal costs (app/kernel/journal/journal.js), by kind
// of edit and size of board. A declared edit should cost what it changed, whatever the board holds.
//
//   node scripts/perf-journal-write.cjs [--project NAME=FILE.json ...] [--json]
//
// Boards: the 25,600-object board of tests/pcb/dense-board.js, and any saved project given with
// --project (AFC v4). Each edit is made as the editor makes it: a mark before, the change, a
// checkpoint, then record() with what the edit declares. Reported per edit: the three calls together
// (median, microseconds) and how many values the store serialised to find the change.
const fs = require("node:fs");
const {appFile} = require("../tests/support/app-source-paths.cjs");
for (const m of ["model", "parts", "spatial", "connectivity", "undo-store"]) require(appFile(m + ".js"));
require("../tests/pcb/dense-board.js");
const U = WaffleUndoStore, J = WaffleJournal, A = Waffle, args = process.argv.slice(2), now = () => performance.now();
const median = l => { const s = [...l].sort((a, b) => a - b); return s[s.length >> 1]; };
const boards = new Map([["dense", () => { const {d, defs} = makeWaffleBenchmarkBoard(), p = A.project("Dense"); p.documents = [d]; p.library = [...defs.values()]; return {project: p, doc: d}; }]]);
for (let k = 0; k < args.length; k++) if (args[k] === "--project") {
  const [name, file] = args[++k].split("=");
  boards.set(name, () => { const project = JSON.parse(fs.readFileSync(file, "utf8")); return {project, doc: project.documents.find(d => d.kind === "pcb")}; });
}
// Counts JSON.stringify calls while fn runs.
const real = JSON.stringify;
function counted(fn) { let n = 0; JSON.stringify = function (...a) { n++; return real.apply(JSON, a); }; try { fn(); } finally { JSON.stringify = real; } return n; }

function measure(name, make) {
  const {project, doc} = make(), history = [], future = [];
  globalThis.ATRIUM_UNDO_VERIFY = false;
  U.reset(); U.mark(project, {}); U.prime();
  const vias = doc.items.filter(i => i.kind === "via"), pick = k => vias[(k * 97) % vias.length];
  let made = 0;
  const kinds = {
    "move one via": k => { const v = pick(k); return {change: () => { v.x += .1; }, declare: {doc, items: [v]}}; },
    "move 100 vias": k => { const list = Array.from({length: 100}, (_, j) => pick(k * 100 + j)); return {change: () => { for (const v of list) v.x += .1; }, declare: {doc, items: list}}; },
    "add a via at the end": () => { const v = {id: "new" + ++made, kind: "via", x: 1, y: 1, net: "N1", diameter: .6, drill: .3}; return {change: () => { doc.items.push(v); }, declare: {doc, items: [v]}}; },
    "remove a via from the middle": k => { const v = pick(k + 7); return {change: () => { doc.items.splice(doc.items.indexOf(v), 1); vias.splice(vias.indexOf(v), 1); }, declare: {doc, items: [v]}}; },
    // An edit that says only that no item's content changed: everything outside the items is compared.
    "add a via, naming nothing": () => { const v = {id: "new" + ++made, kind: "via", x: 1, y: 1, net: "N1", diameter: .6, drill: .3}; return {change: () => { doc.items.push(v); }, declare: {doc, items: []}}; },
    // An edit that declares nothing at all: the whole project is compared.
    "move one via, nothing declared": k => { const v = pick(k); return {change: () => { v.x += .1; }, declare: undefined, n: 5}; }};
  const out = {board: name, objects: doc.items.length, edits: {}};
  for (const [kind, make] of Object.entries(kinds)) {
    const times = [], change = [], strings = [];
    for (let k = 0; k < 40; k++) {
      const e = make(k);
      if (e.n && k >= e.n) break;
      let t = now(); const before = U.mark(project, {}); let spent = now() - t;
      t = now(); e.change(); change.push(now() - t);
      t = now(); U.checkpoint(history, future, before, kind); spent += now() - t;
      const n = counted(() => { t = now(); J.record(project, e.declare); spent += now() - t; });
      times.push(spent); strings.push(n);
    }
    out.edits[kind] = {us: Math.round(median(times) * 1000), changeUs: Math.round(median(change) * 1000), serialised: median(strings)};
  }
  U.reset();
  return out;
}
const results = [];
for (const [name, make] of boards) results.push(measure(name, make));
if (args.includes("--json")) console.log(JSON.stringify(results));
else for (const r of results) {
  console.log("\n" + r.board + ": " + r.objects + " objects");
  for (const [kind, e] of Object.entries(r.edits)) console.log("  " + kind.padEnd(32) + String(e.us).padStart(7) + " µs to record, " + String(e.serialised).padStart(6) + " values serialised (the change itself: " + e.changeUs + " µs)");
}
