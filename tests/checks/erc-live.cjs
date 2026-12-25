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
const A = Waffle, E = WaffleERC, U = WaffleUndoStore, now = () => performance.now();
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
  const cache = new WeakMap(), ver = s => { const v = U.documentVersions(s, p); return v ? v.floor + "/" + v.items + "/" + v.outer + "/" + v.library : null; };
  return () => {
    const v0 = U.documentVersions(p.documents[0], p), it = E.steps(p, {cache, stamp: v0 ? v0.floor + "/" + v0.library + "/" + v0.project : "", sheetVersion: ver});
    let r = it.next(); while (!r.done) r = it.next(); return r.value;
  };
}
function same(p, live, label) {
  const a = live().messages.map(key).sort(), b = E.run(p).messages.map(key).sort();
  assert.deepEqual(a, b, label + ": the live result equals a fresh run");
}
function edits(p, rounds, label) {
  U.reset(); U.touch(p); U.sync(p);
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
    U.touch(p); U.sync(p);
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
  U.record(project);
  const fresh = E.run(project);
  const N = WaffleNetsPanel, compile = H.compileCached, summary = N.summary;
  let builds = 0, summaries = 0, wire;
  H.compileCached = (...args) => { builds++; return compile(...args); };
  N.summary = (...args) => { summaries++; return summary(...args); };
  try {
    const context = {project, generation:1, progress:row => {wire = row.hierarchy;},
      store:{documentIndex:id => project.documents.findIndex(doc => doc.id === id)}};
    const reply = await worker.run("schematic-live", {check:true, calculationSnapshot:null}, context);
    assert.ok(wire, "one check sends its hierarchy before finishing checks");
    assert.equal(reply.hierarchy, null);
    const separate = await worker.run("schematic-live", {}, context);
    assert.equal(separate.hierarchy, wire, "a later navigation request reuses the same hierarchy payload");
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
// After an edit the worker sends only the findings that differ from the list the page holds; the page ends with the whole list.
async function changedFindings() {
  const W = WaffleSchematicWire, worker = WaffleSchematicWorker, project = synthetic(), text = m => JSON.stringify({...m, time:undefined});
  const store = {documentIndex:id => project.documents.findIndex(doc => doc.id === id)};
  let pass = 0, held;
  const ask = async from => {
    const args = {check:true, hierarchy:false, calculationSnapshot:null, pass:++pass, from:from?.pass};
    return {wire:structuredClone((await worker.run("schematic-live", args, {project, generation:pass, store})).result), pass};
  };
  const receive = (reply, from) => ({...W.restoreERC(project, reply.wire, null, from?.messages), pass:reply.pass});
  const edit = (sheet, ref) => { const doc = project.documents[sheet], item = doc.items.find(i => i.kind === "part"); item.ref = ref; U.record(project, {doc, items:[item]}); };
  const whole = (r, label) => assert.deepEqual(r.messages.map(text), E.run(project).messages.map(text), label);
  try {
    U.reset(); U.touch(project); U.sync(project);
    const first = await ask();
    assert.ok(first.wire.messages && !first.wire.changes, "the first pass sends every finding");
    held = receive(first); whole(held, "first");
    assert.ok(held.messages.length > 20);

    edit(0, "X1");
    const second = await ask(held), rows = second.wire.changes.filter(row => !Array.isArray(row));
    assert.ok(!second.wire.messages && rows.length && rows.length < held.messages.length / 2, "an edit sends what changed: " + rows.length + " of " + held.messages.length);
    const next = receive(second, held); whole(next, "after an edit");
    assert.equal(next.change.from, held.messages);
    assert.equal(next.messages.length, held.messages.length - next.change.gone.length + next.change.added.length);
    const before = new Set(held.messages);
    assert.ok(next.messages.every(m => before.has(m) || next.change.added.includes(m)), "a finding that stays is the object the page had");
    held = next;

    edit(1, "X2"); await ask(held); // superseded: this reply never reaches the page
    edit(2, "X3");
    const later = await ask(held);
    assert.ok(later.wire.changes, "a lost reply does not cost a whole list");
    held = receive(later, held); whole(held, "after a lost reply");

    // A list this worker does not have (another worker sent it, or Compile made it) is replaced whole.
    const other = await ask({pass:99});
    assert.ok(other.wire.messages && !other.wire.changes); whole(receive(other, held), "after another worker");
    console.log("ok - a live pass sends the findings that changed, through lost replies and a new worker");
  } finally { U.reset(); }
}
require("../support/async-suite.cjs")(async () => { await workerTopology(); await changedFindings(); });
