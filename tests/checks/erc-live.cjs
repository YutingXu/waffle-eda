"use strict";
// Live ERC (app/packages/erc/erc.js steps with options.cache, erc-live.js): each sheet's graph and findings, the
// project compile (kept while no sheet's connectivity changed) and each project net's findings are reused
// while unchanged. Random edits on a synthetic hierarchy-free 8-sheet project and on every corpus project
// with sheets: the live (cached) result always equals a fresh run. Prints the time per edit.
// Run: scripts/test-jsc.sh erc-live   (or node tests/checks/erc-live.cjs)
const assert = require("node:assert/strict");
const {nativeCADCases}=require("../support/native-cad.cjs");
const {publicPiDP}=require("../support/public-pidp.cjs");
if (!globalThis.performance) globalThis.performance = {now: () => Date.now()};
for (const m of ["model", "parts", "sch-objects", "hierarchy", "net-ties", "multichannel", "messages", "erc", "undo-store"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
const A = Waffle, E = WaffleERC, U = WaffleUndoStore, J = WaffleJournal, now = () => performance.now();
let seed = 7;
const rnd = n => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
function synthetic(n = 8, parts = 24) {
  const p = A.project("Live"), lib = {id: "ic", name: "IC", prefix: "U", symbol: {shapes: [], pins: Array.from({length: 8}, (_, i) => ({number: String(i + 1), name: "P" + (i + 1), x: i < 4 ? -10 : 10, y: (i % 4) * 2.54, electrical: [0, 2, 4, 1][i % 4]}))}};
  p.library = [lib]; p.documents = [];
  for (let s = 0; s < n; s++) {
    const d = A.sheet("schematic", "Sheet " + (s + 1)); d.items = [];
    for (let k = 0; k < parts; k++) {
      const x = (k % 6) * 40, y = Math.floor(k / 6) * 30;
      d.items.push({id: "u" + s + "_" + k, kind: "part", def: "ic", ref: "U" + (s * 100 + k), x, y, angle: 0});
      for (let pin = 0; pin < 8; pin++) {
        const px = x + (pin < 4 ? -10 : 10), py = y + (pin % 4) * 2.54, ex = px + (pin < 4 ? -5 : 5);
        d.items.push({id: "w" + s + "_" + k + "_" + pin, kind: "wire", points: [[px, py], [ex, py]]});
        if (pin % 2 === 0) d.items.push({id: "l" + s + "_" + k + "_" + pin, kind: pin === 4 && k % 5 === 0 ? "power" : "netlabel", x: ex, y: py, text: pin === 4 && k % 5 === 0 ? "VCC" : "N" + ((s * 7 + k * 3 + pin) % 60)});
      }
    }
    p.documents.push(d);
  }
  return p;
}
const key = m => [m.class, m.check, m.text, m.objectId, m.documentId, (m.point || []).join(",")].join("|");
function liveRunner(p) {
  const cache = new WeakMap(), ver = s => { const v = J.documentVersions(s, p); return v ? v.floor + "/" + v.items + "/" + v.outer + "/" + v.library : null; };
  return () => {
    const v0 = J.documentVersions(p.documents[0], p), it = E.steps(p, {cache, stamp: v0 ? v0.floor + "/" + v0.library + "/" + v0.project : "", sheetVersion: ver});
    let r = it.next(); while (!r.done) r = it.next(); return r.value;
  };
}
function same(p, live, label) {
  const a = live().messages.map(key).sort(), b = E.run(p).messages.map(key).sort();
  assert.deepEqual(a, b, label + ": the live result equals a fresh run");
}
function edits(p, rounds, label) {
  U.reset(); J.touch(p); J.sync(p);
  const live = liveRunner(p); live();
  const times = [];
  for (let k = 0; k < rounds; k++) {
    const sheets = p.documents.filter(d => d.kind === "schematic"), d = sheets[rnd(sheets.length)], items = d.items;
    if (!items.length) continue;
    const i = items[rnd(items.length)], op = rnd(6);
    if (op === 0 && (i.kind === "netlabel" || i.kind === "power") && i.text) i.text = i.text.endsWith("_X") ? i.text.slice(0, -2) : i.text + "_X";
    else if (op === 1 && i.points) i.points[0] = [i.points[0][0] + (rnd(2) ? .1 : -.1), i.points[0][1]];
    else if (op === 2 && i.kind === "part") { i.x += rnd(2) ? 2.54 : -2.54; }
    else if (op === 3) d.items = items.filter(x => x !== i);
    else if (op === 4 && i.kind === "part") i.ref = i.ref.endsWith("A") ? i.ref.slice(0, -1) : i.ref + "A";
    else if (op === 5) items.push({id: "nerc" + k, kind: "noerc", x: i.x ?? i.points?.[0]?.[0] ?? 0, y: i.y ?? i.points?.[0]?.[1] ?? 0});
    J.touch(p); J.sync(p);
    const t = now(); live(); times.push(now() - t);
    if (k % 7 === 6) same(p, live, label + " after edit " + (k + 1));
  }
  same(p, live, label);
  times.sort((a, b) => a - b);
  return times;
}
const t = edits(synthetic(), 40, "synthetic 8 sheets");
console.log("ok - synthetic 8 sheets: the live result equals a fresh run after 40 random edits (median " + t[t.length >> 1].toFixed(1) + " ms per edit)");
let files=0;
for (const [label,design] of [...nativeCADCases(),["PiDP-11",publicPiDP()]]) {
  const p=A.validate(design);
  if (!p.documents.some(d => d.kind === "schematic")) continue;
  edits(p, 12, label); files++;
}
console.log("ok - " + files + " corpus projects: the live result equals a fresh run after random edits");
U.reset();

async function workerTopology() {
  for (const m of ["schematic-wire", "schematic-worker", "sheet-connections", "nets-panel"])
    require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const H = WaffleHierarchy, W = WaffleSchematicWire, worker = WaffleSchematicWorker;
  const project = synthetic(2, 2), [root, child] = project.documents;
  const symbol = WaffleSchObjects.make("sheetsymbol", [80, 20], {name:"Repeat(CH,1,2)", sheet:child.id});
  root.items.push(symbol);
  J.record(project);
  const fresh = E.run(project);
  const N = WaffleNetsPanel, compile = H.compileCached, summary = N.summary;
  let builds = 0, summaries = 0;
  H.compileCached = (...args) => { builds++; return compile(...args); };
  N.summary = (...args) => { summaries++; return summary(...args); };
  try {
    const context = {project, generation:1,
      store:{documentIndex:id => project.documents.findIndex(doc => doc.id === id)}};
    const reply = await worker.run("schematic-live", {check:true, calculationSnapshot:null}, context);
    assert.deepEqual(Object.keys(reply), ["result"], "a check sends its findings, not the hierarchy");
    const {hierarchy:wire} = await worker.run("schematic-live", {}, context);
    assert.equal((await worker.run("schematic-live", {}, context)).hierarchy, wire, "a later navigation request reuses the same hierarchy payload");
    await worker.run("schematic-connections", {}, context);
    const nets = await worker.run("schematic-nets", {docId:root.id}, context);
    const sorted = await worker.run("schematic-nets", {docId:root.id, filter:{sort:"name", dir:-1}}, context);
    assert.deepEqual(sorted.rows.map(row => row.name), nets.rows.map(row => row.name).reverse());
    const term = nets.rows[0].name.toLowerCase();
    const filtered = await worker.run("schematic-nets", {docId:root.id, filter:{query:term}}, context);
    assert.ok(nets.total > 1 && filtered.rows.length < filtered.total, "the count retains unfiltered rows");
    assert.equal(nets.total, filtered.total);
    assert.deepEqual(filtered.rows, nets.rows.filter(row => row.name.toLowerCase().includes(term)));
    assert.deepEqual(filtered.classes, nets.classes);
    assert.equal(summaries, 1, "a change to filter or sort reuses the summary");
    assert.equal(builds, 1);
    const restore = W.restoreHierarchy(project, globalThis.structuredClone ? structuredClone(wire) : wire);
    let step;
    do {step = restore.next();} while (!step.done);
    const graph = step.value;
    assert.ok(graph.instances.length > project.documents.length, "repeated occurrences survive the transfer");
    assert.ok(graph.instances.some(i => i.doc === child && i.symbol === symbol && i.parent.doc === root));
    assert.deepEqual(graph.nets.map(n => [n.name,n.pins.length]), fresh.hierarchy.nets.map(n => [n.name,n.pins.length]));
    const net = graph.nets.find(n => n.pins.some(p => p.doc === child));
    const pin = net.pins.find(p => p.doc === child);
    assert.ok(child.items.includes(pin.part), "the hydrated pin references its live part");
    // Cross-probe reads parts, pins, wires and net tags from this hierarchy (WaffleCrossProbe): the compiler's lookups.
    const lookups = h => [...h.byInstance].map(([id, g]) => [id, g.instance.id, ...[g.byPin, g.byWire, g.byTag].map(m => [...m].sort())]);
    const locals = h => h.nets.map(n => [...n.local].map(({inst, net}) => [inst.id, net.names, [...net.pins].map(p => p.i.id + "/" + p.pin.number)]));
    assert.deepEqual(lookups(graph), lookups(fresh.hierarchy));
    assert.ok(lookups(graph).some(([, , pins, wires, tags]) => pins.length && wires.length && tags.length));
    assert.deepEqual([...graph.byDoc].map(([id, g]) => [id, g.instance.id]), [...fresh.hierarchy.byDoc].map(([id, g]) => [id, g.instance.id]));
    assert.deepEqual(locals(graph), locals(fresh.hierarchy));
    assert.deepEqual(reply.result.messages.map(key), fresh.messages.map(key));
    console.log("ok - shared worker topology and ERC parity through repeated sheet instances");
  } finally {H.compileCached = compile; N.summary = summary; U.reset();}
}
// The editor's live check with the design worker's code behind a copy of each message: after an edit the worker sends only the
// findings that differ from the list the page holds, and the page shows what a fresh run finds.
async function changedFindings() {
  require("../support/follow.cjs").page({runs: true});
  for (const m of ["i18n", "nav-common", "project-session", "diagnostics", "erc-findings", "checks", "live-schematic", "erc-live"])
    require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const G = globalThis, K = WaffleChecks, F = WaffleERCFindings, project = synthetic(), prefs = {}, replies = [], copy = v => JSON.parse(JSON.stringify(v));
  const host = {project:() => project, revision:() => revision, defs:() => null, doc:() => project.documents[0], panes:() => [], on() {}};
  const old = Object.fromEntries(["document", "WaffleNavHost", "WafflePref", "WafflePrefs", "WafflePower", "WaffleDesignWorker"].map(k => [k, G[k]]));
  let revision = 1, lost = false, restarted = false, serviceFailed = false, changed, compiled = new Set();
  G.document = {hidden:false, addEventListener() {}, getElementById:() => null, querySelector:() => null};
  G.WaffleNavHost = host;
  G.WafflePref = {get:(k, d) => prefs[k] ?? d};
  G.WafflePrefs = {registerPage() {}, on:(keys, f) => { if (keys === "checks.") changed = f; }};
  G.WafflePower = {visible:() => true, efficient:() => false, onChange:() => () => {}};
  G.WaffleDesignWorker = {run: async (_, operation, args) => {
    if (serviceFailed) throw Object.assign(Error("Search, navigation and the schematic checks stopped working."), {code:"service-failed"});
    const store = {documentIndex:id => project.documents.findIndex(doc => doc.id === id)};
    const reply = await WaffleSchematicWorker.run(operation, {...copy(args), ...(restarted && {from:-1})}, {project, generation:revision, store});
    if (lost) { lost = false; throw Object.assign(Error("superseded"), {name:"AbortError"}); }
    if (!args.check) return reply;
    replies.push(copy(reply.result));
    return copy(reply);
  }};
  const text = v => JSON.stringify({...v, raw:{...v.raw, time:undefined}}), shown = () => K.violations({source:"erc"});
  const settle = async label => {
    WaffleFollow.plan("erc", {now:true});
    for (let k = 0; k < 2000 && WaffleFollow.pending("erc", project); k++) await new Promise(done => setTimeout(done, 1));
    const options = {live:true, compiled, real:prefs["checks.liveSeverity"] === "real"};
    const fresh = E.run(project).messages.map(m => F.fromERC(m, options)).filter(Boolean).map(text);
    assert.ok(fresh.length > 20 && shown().map(text).join("\n") === fresh.join("\n"), label + ": the page shows what a fresh run finds");
    assert.equal(K.problemReport(project).total, shown().length, label + ": the count follows the changes");
    return replies.at(-1);
  };
  const edit = (sheet, ref) => { const doc = project.documents[sheet], item = doc.items.find(i => i.kind === "part"); if (ref) item.ref = ref; else doc.items.splice(doc.items.indexOf(item), 1); J.record(project, {doc, items:[item]}); revision++; };
  try {
    U.reset(); J.touch(project); J.sync(project); WaffleFollow.reset(); K.clear();
    WaffleFollowHost.attach(host); WaffleNavCommon.hostReady(host);
    assert.ok((await settle("first")).messages, "the first pass sends every finding");
    assert.ok(!WaffleLiveSchematic.peek(host), "a check alone brings no compiled project");
    const {hierarchy} = await WaffleLiveSchematic.request(host), names = h => Array.from(h.nets, n => n.name);
    assert.deepEqual(names(hierarchy), names(E.run(project).hierarchy), "a click that asks gets it");
    assert.equal(WaffleLiveSchematic.peek(host).hierarchy, hierarchy);
    const before = shown(), objects = new Set(before);
    edit(0, "X1");
    const rows = (await settle("after an edit")).changes.filter(row => !Array.isArray(row));
    assert.ok(rows.length && rows.length < before.length / 2, "an edit sends what changed: " + rows.length + " of " + before.length);
    assert.equal(shown().filter(v => !objects.has(v)).length, rows.length, "a finding that stays is the object the page had");
    edit(1, null);
    await settle("after a deletion");
    assert.ok(shown().length !== before.length);
    edit(1, "X2"); lost = true;
    assert.ok((await settle("after a lost reply")).changes, "a lost reply does not cost a whole list");
    // A list the worker does not have (Compile made it, or another worker sent it) is replaced whole.
    const report = E.run(project);
    compiled = new Set(report.messages.map(F.keyOf).filter(Boolean));
    WaffleERCLive.compiled(project, report); edit(2, "X3");
    assert.ok((await settle("after Compile")).messages);
    restarted = true; edit(3, "X4");
    assert.ok((await settle("with another worker")).messages);
    assert.ok(shown().some(v => v.severity === "hint"));
    prefs["checks.liveSeverity"] = "real"; changed({key:"checks.liveSeverity"});
    await settle("at real severities");
    // When the design worker has failed, existing findings stay published and WaffleFollow marks ERC out of date until a later pass succeeds.
    const kept = shown().map(text);
    serviceFailed = true; edit(0, "X5");
    WaffleFollow.plan("erc", {now:true});
    for (let k = 0; k < 2000 && WaffleFollow.pending("erc", project); k++) await new Promise(done => setTimeout(done, 1));
    assert.deepEqual(shown().map(text), kept, "existing findings stay shown when the worker has failed");
    assert.equal(WaffleFollow.state("erc", project), "failed");
    assert.equal(WaffleFollow.fault("erc", project)?.code, "service-failed");
    assert.equal(K.status(), "ERC: results out of date", "the status bar names the out-of-date ERC checks");
    serviceFailed = false;
    await settle("after recovery from service-failed");
    assert.equal(K.status(), null, "a fresh pass clears the out-of-date status");
    assert.equal(WaffleFollow.state("erc", project), "current");
    console.log("ok - a live pass sends the findings that changed, through lost replies, Compile, a new worker, service-failed and a preference");
  } finally { WaffleFollow.reset(); K.clear(); U.reset(); Object.assign(G, old); }
}
require("../support/async-suite.cjs")(async () => { await workerTopology(); await changedFindings(); });
