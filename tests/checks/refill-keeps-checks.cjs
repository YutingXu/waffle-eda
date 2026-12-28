"use strict";
// A copper refill that lands is announced as an edit is. A check that reads no poured copper goes on over it, and one
// that reads it starts again. What an edit changed is never missed: not one announced together with a refill, before
// or after it, nor one that only the refill's own record brings into the journal.
// Run: scripts/test-jsc.sh refill-keeps-checks   (or node tests/checks/refill-keeps-checks.cjs)
const assert = require("node:assert/strict");
// Every look at the clock is a slice's whole time later: a slice ends after one step.
let clock = 0;
Object.defineProperty(globalThis, "performance", {configurable: true, value: {now: () => clock += 10}});
globalThis.WafflePref = {get: (k, d) => d};
for (const m of ["i18n", "power", "model", "parts", "nav-common", "spatial", "sch-objects", "hierarchy", "net-ties", "multichannel", "copper", "messages", "erc", "net-intent", "signals",
  "component-match", "eco", "undo-store", "project-session", "problem-marks", "drc-findings", "erc-findings", "checks", "erc-live", "eco-findings", "checks-cross"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const K = WaffleChecks, S = K.scheduler, U = WaffleUndoStore, J = WaffleJournal, E = WaffleERC;
const res = {id: "res", name: "R", prefix: "R", symbol: {shapes: [], pins: [{number: "1", name: "1", x: 0, y: 0, electrical: 4}, {number: "2", name: "2", x: 10, y: 0, electrical: 4}]},
  footprint: {name: "R", shapes: [], pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}, {number: "2", x: 2, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}]}};
const part = (n, more) => ({kind: "part", id: "r" + n, def: "res", ref: "R" + n, x: n * 40, y: 0, angle: 0, ...more});

// The editor's order of work for an edit and for a refill (editor.js applyChange and derive), with every frame and
// every slice run by hand.
function editor() {
  const sheet = {kind: "schematic", id: "s", name: "Sheet", items: [part(1), part(2)]};
  const board = {kind: "pcb", id: "b", name: "Board", outline: [[0, 0], [50, 0], [50, 50], [0, 50]], items: [part(1, {id: "b1", layer: "Top", pinNets: {}})],
    pcbDrawing: {annotations: {}, pours: [{layer: "Top", net: "GND", polygon: "p", data: "0"}], pourSignatures: {p: "0"}}};
  const project = {format: "atrium", name: "Refill", library: [res], documents: [sheet, board]};
  const now = new Map(), framed = new Map(), jobs = new Map(), past = [], ahead = [];
  let revision = 1, authored = 1, copper = 0;
  U.reset(); J.touch(project); J.sync(project); S.reset(); K.clear();
  const host = {project: () => project, doc: () => sheet, currentId: () => sheet.id, docById: id => project.documents.find(d => d.id === id), panes: () => [], defs: () => new Map([[res.id, res]]),
    revision: () => revision, authoredRevision: () => authored, info() {},
    on(name, f, o) { const all = o?.frame ? framed : now; (all.get(name) || all.set(name, []).get(name)).push(f); return () => {}; },
    stageEdit(phase, key, fn) { const job = {fn, phase}; jobs.set(key, job); return {current: () => jobs.get(key) === job, cancel() { if (jobs.get(key) === job) jobs.delete(key); }}; }};
  const announce = detail => { for (const f of now.get("change") || []) f(detail); };
  const h = {host, project, sheet, board,
    frame() { for (const f of framed.get("change") || []) f(); },
    edit(change, {record = true, frame = true} = {}) {
      const before = record && U.mark(project, {current: sheet.id});
      change(); revision++; authored++; jobs.clear();
      if (record) { U.checkpoint(past, ahead, before); J.record(project); } else J.touch(project);
      announce({}); if (frame) h.frame();
    },
    // named: false, as the first refill of an imported pour: it says nothing of what it changed, and waits to be recorded.
    refill({folder = false, frame = true, named = true} = {}) {
      if (folder) J.sync(project);
      copper++;
      board.pcbDrawing.pours = [{layer: "Top", net: "GND", polygon: "p", data: String(copper)}]; board.pcbDrawing.pourSignatures = {p: String(copper)};
      revision++;
      if (named) J.record(project, {doc: board, items: [], fields: ["pcbDrawing", "sourcePourSignature"]}); else J.touch(project, undefined);
      announce({source: "pours"}); if (frame) h.frame();
    },
    // One slice of a task (no time left: one step of it), or all that is left of it.
    slice(key) { const job = jobs.get(key); if (!job) return false; jobs.delete(key); job.fn(() => true, {timeRemaining: () => 0}); return true; },
    finish(key) { let n = 0; while (h.slice(key)) assert.ok(n++ < 10000, key + " ends"); }};
  S.attach(host);
  return h;
}
const steps = E.steps;
let passes = 0;
globalThis.WaffleERC = {...E, steps: (...args) => { passes++; return steps(...args); }};
const texts = messages => messages.filter(m => ["Error", "Warning", "Fatal"].includes(m.class)).map(m => m.text).sort();
const shown = () => texts(WaffleERCLive.live().result.messages);
const attachERC = h => { K.attach(h.host); h.finish("erc:live"); passes = 0; };
const upToDate = (h, label) => assert.deepEqual(shown(), texts(E.run(h.project).messages), label);
let passed = 0;
const test = (name, fn) => { fn(); passed++; console.log("ok - " + name); };

test("a client that says what it reads runs once over three refills; one that does not runs once per change", () => {
  const h = editor(), runs = {sheets: [0, 0], silent: [0, 0], copper: [0, 0]};
  const versions = () => { const v = J.documentVersions(h.sheet, h.project); return v && v.items + "/" + v.outer; };
  const copper = () => { const v = J.documentVersions(h.board, h.project); return v && versions() + "/" + v.pours; };
  for (const [id, reads] of [["sheets", versions], ["silent", undefined], ["copper", copper]]) {
    const stamp = reads || copper; let done = null;
    S.client({id, key: () => id, docs: () => [h.sheet], reads, due: () => done !== stamp(),
      *start() { runs[id][0]++; const v = stamp(); for (let i = 0; i < 12; i++) yield; done = v; runs[id][1]++; }});
  }
  h.edit(() => h.sheet.items.push(part(3)));
  for (let i = 0; i < 3; i++) { for (const id in runs) { h.slice(id); h.slice(id); } h.refill(); }
  for (const id in runs) h.finish(id);
  assert.deepEqual(runs, {sheets: [1, 1], silent: [4, 1], copper: [4, 1]}, "[starts, finishes]");
  h.refill();
  assert.ok(!S.pending("sheets", h.sheet), "a finished pass is not due again");
});

test("live ERC goes on over refills and publishes what a fresh run finds", () => {
  const h = editor(); attachERC(h);
  h.edit(() => h.sheet.items.push(part(3)));
  for (let i = 0; i < 3; i++) { h.slice("erc:live"); assert.ok(S.running("erc"), "the pass is under way"); h.refill(); }
  h.finish("erc:live");
  assert.equal(passes, 1); assert.ok(shown().some(text => text.includes("R3"))); upToDate(h, "after the refills");
  h.refill();
  assert.ok(!S.pending("erc", h.project), "the findings stay current when copper lands");
});

test("an edit announced with a refill, before it or after it starts the check again", () => {
  for (const order of ["edit, refill", "refill, edit"]) {
    const h = editor(); attachERC(h);
    h.edit(() => h.sheet.items.push(part(3))); h.slice("erc:live");
    // Both reach the scheduler before it plans.
    for (const what of order.split(", ")) what === "refill" ? h.refill({frame: false}) : h.edit(() => h.sheet.items.push(part(4)), {frame: false});
    h.frame(); h.finish("erc:live");
    assert.equal(passes, 2, order); assert.ok(shown().some(text => text.includes("R4")), order); upToDate(h, order);
  }
  const h = editor(); attachERC(h);
  h.edit(() => h.sheet.items.push(part(3))); h.slice("erc:live"); h.refill(); h.slice("erc:live");
  h.edit(() => h.sheet.items.push(part(4))); h.finish("erc:live");
  assert.equal(passes, 2); upToDate(h, "an edit after the refill");
});

test("the journal's settled count: the same over a refill, other after an edit, null while something waits", () => {
  const h = editor(), at = () => J.settledVersion(h.project), first = at();
  assert.ok(first != null); assert.equal(J.settledVersion({...h.project}), null, "another project");
  h.refill(); assert.equal(at(), first);
  h.refill({named: false}); assert.equal(at(), null); assert.equal(J.recordedVersion(), first, "the plain count does not say so");
  J.sync(h.project); assert.equal(at(), first, "it was copper alone");
  h.board.items.pop(); h.refill({named: false}); assert.equal(at(), null); J.sync(h.project);
  assert.ok(at() != null && at() !== first, "it took an object of the board");
});

test("an edit hidden behind a refill that waits to be recorded is found, during a pass and after it", () => {
  for (const running of [true, false]) for (const recorded of [true, false]) {
    const h = editor(); attachERC(h);
    h.edit(() => h.sheet.items.push(part(3)));
    if (running) h.slice("erc:live"); else h.finish("erc:live");
    h.sheet.items.push(part(4)); h.refill({named: false}); if (recorded) J.sync(h.project);
    h.finish("erc:live");
    assert.equal(passes, 2, [running, recorded].join()); assert.ok(shown().some(text => text.includes("R4"))); upToDate(h, "the hidden edit");
  }
});

test("an edit nobody announced is found when the refill records it, during a pass and after it", () => {
  for (const running of [true, false]) {
    const h = editor(); attachERC(h);
    h.edit(() => h.sheet.items.push(part(3)));
    if (running) h.slice("erc:live"); else h.finish("erc:live");
    h.sheet.items.push(part(4)); J.touch(h.project);
    h.refill({folder: true}); h.finish("erc:live");
    assert.equal(passes, 2, running ? "during" : "after"); assert.ok(shown().some(text => text.includes("R4"))); upToDate(h, "the hidden edit");
  }
});

test("a pass whose inputs the journal could not show starts again", () => {
  for (const later of [true, false]) {
    const h = editor(); attachERC(h);
    const read = J.projectDocumentVersions, one = J.documentVersions;
    let known = false;
    globalThis.WaffleJournal = {...J, projectDocumentVersions: (...a) => known ? read(...a) : null, documentVersions: (...a) => known ? one(...a) : null};
    try {
      h.edit(() => h.sheet.items.push(part(3))); h.slice("erc:live"); known = later;
      h.refill(); known = true; h.finish("erc:live");
    } finally { globalThis.WaffleJournal = J; }
    assert.equal(passes, 2); upToDate(h, "unrecorded");
  }
});

test("a pass that ends before the frame that plans the refills shows and keeps nothing out of date", () => {
  const read = J.projectDocumentVersions, one = J.documentVersions;
  for (const known of [true, false]) {
    const h = editor(); attachERC(h); let hide = !known;
    globalThis.WaffleJournal = {...J, projectDocumentVersions: (...a) => hide ? null : read(...a), documentVersions: (...a) => hide ? null : one(...a)};
    try {
      h.edit(() => h.sheet.items.push(part(3))); h.slice("erc:live"); hide = false;
      h.refill({frame: false}); h.sheet.items.push(part(4)); J.touch(h.project); h.refill({folder: true, frame: false});
      while (S.running("erc")) h.slice("erc:live");
      assert.ok(!shown().some(text => text.includes("R3")), "known: " + known);
      h.frame(); h.finish("erc:live"); upToDate(h, "known: " + known);
    } finally { globalThis.WaffleJournal = J; }
  }
});

test("a pass that began after its edit was recorded goes on, though the edit was planned before that", () => {
  const h = editor(); attachERC(h);
  h.edit(() => h.sheet.items.push(part(3)), {record: false}); J.sync(h.project); h.slice("erc:live");
  h.refill(); h.refill(); h.finish("erc:live");
  assert.equal(passes, 1); upToDate(h, "after the refills");
});

test("calculations that follow a refill with the same results leave the pass as it is", () => {
  const h = editor(); attachERC(h);
  const had = globalThis.WaffleCalculations, at = revision => revision === S.host().revision() ? 1 : 0;
  globalThis.WaffleCalculations = {...had, generationOf: (p, revision) => at(revision), knownSnapshot: (p, revision) => ({revision, generation: at(revision), records: []})};
  try {
    h.edit(() => h.sheet.items.push(part(3))); h.slice("erc:live"); assert.ok(S.running("erc"));
    h.refill(); h.finish("erc:live");
    assert.equal(passes, 1); upToDate(h, "after the refill");
  } finally { if (had) globalThis.WaffleCalculations = had; else delete globalThis.WaffleCalculations; }
});

test("an announced edit is never taken for a refill, whatever the client says it reads", () => {
  for (const order of ["edit, refill", "refill, edit"]) {
    const h = editor(); let starts = 0, done = false;
    S.client({id: "same", key: () => "same", docs: () => [h.sheet], reads: () => "same", due: () => !done, *start() { starts++; yield; yield; done = true; }});
    h.edit(() => h.sheet.items.push(part(3))); h.slice("same"); h.refill({frame: false}); // (planned at once; what follows waits for the frame)
    for (const what of order.split(", ")) what === "refill" ? h.refill({frame: false}) : h.edit(() => {}, {frame: false});
    h.frame(); h.finish("same");
    assert.equal(starts, 2, order);
  }
});

test("a check that failed is tried again when copper lands, as it was before", () => {
  const h = editor(); let starts = 0, done = false;
  S.client({id: "fails", key: () => "fails", docs: () => [h.sheet], reads: () => "same", due: () => !done, *start() { if (starts++) done = true; else throw Error("expected: the first pass fails"); }});
  const warn = console.warn; console.warn = () => {};
  try { h.edit(() => h.sheet.items.push(part(3))); h.finish("fails"); h.refill(); h.finish("fails"); } finally { console.warn = warn; }
  assert.equal(starts, 2);
});

test("calculated values that a refill drops start ERC again", () => {
  const h = editor(); let generation = 3;
  globalThis.WaffleCalculations = {generationOf: () => generation, knownSnapshot: () => null};
  try {
    attachERC(h); generation = 0;
    h.edit(() => h.sheet.items.push(part(3))); h.slice("erc:live");
    generation = 4; h.refill(); generation = 0; h.finish("erc:live");
    assert.equal(passes, 2);
  } finally { delete globalThis.WaffleCalculations; }
});

require("../support/async-suite.cjs")(async () => {
  // The comparison of the sheets with the board waits for its plan: the refill lands meanwhile.
  const engine = WaffleECO, turn = () => new Promise(resolve => setTimeout(resolve, 0));
  let plans = 0, open;
  globalThis.WaffleECO = {...engine, async planAsync(p, o, current) { plans++; await new Promise(resolve => { open = resolve; }); return engine.planAsync(p, o, current); }};
  const settle = async h => { for (let i = 0; i < 20; i++) { h.slice("cross:live"); open?.(); open = null; await turn(); } };
  const missing = () => K.violations({source: "cross"}).map(v => v.text).join("; ");
  try {
    const h = editor(); K.attach(h.host); WaffleChecksCross.attach(h.host);
    S.plan("cross", {now: true}); await settle(h);
    for (const [hidden, named] of [[false, true], [true, true], [true, false]]) {
      const [seen, unseen] = named ? [5, 6] : [7, 8];
      plans = 0; h.edit(() => h.sheet.items.push(part(hidden ? seen : 3)));
      S.plan("cross", {now: true}); h.slice("cross:live"); await turn();
      assert.equal(plans, 1);
      if (hidden) {
        // The comparison ends before the frame that plans the refill: what it found is not shown.
        h.refill({frame: false}); h.sheet.items.push(part(unseen)); J.touch(h.project); h.refill({folder: named, named, frame: false});
        await settle(h);
        assert.doesNotMatch(missing(), RegExp("R" + seen));
        h.frame(); S.plan("cross", {now: true}); // (its 0.8 s wait)
      } else h.refill();
      await settle(h);
      assert.equal(plans, hidden ? 2 : 1, hidden ? "the hidden edit is compared" : "the comparison goes on");
      assert.match(missing(), hidden ? RegExp("R" + unseen) : /R3/);
    }
    // The same for a comparison that began while the journal could not show what it read.
    h.edit(() => h.sheet.items.push(part(9)));
    globalThis.WaffleJournal = {...J, projectDocumentVersions: () => null, documentVersions: () => null};
    S.plan("cross", {now: true}); h.slice("cross:live"); await turn();
    globalThis.WaffleJournal = J;
    h.refill({frame: false}); h.sheet.items.push(part(10)); J.touch(h.project); h.refill({folder: true, frame: false});
    await settle(h);
    assert.doesNotMatch(missing(), /R9/);
    S.plan("cross", {now: true}); await settle(h);
    assert.match(missing(), /R9.*R10/);
  } finally { globalThis.WaffleECO = engine; S.reset(); U.reset(); }
  console.log(passed + 1 + " refill tests passed");
}, {exit: true});
