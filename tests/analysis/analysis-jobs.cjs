"use strict";
// The PDN and thermal runs as jobs: the page (WaffleJobHost, real worker threads and the app's own worker sources)
// answers what MCP answers (runNow), to the bit apart from recorded times, whatever is edited or lost on the way.
const assert = require("node:assert/strict"), {createHash} = require("node:crypto");
const {appFile} = require("../support/app-source-paths.cjs"), page = require("../support/worker-threads.cjs").install({refuse: text => refuse && !text.includes("importScripts(")});
let refuse = false;
for (const m of ["model", "stackup", "pcb-pours", "board-shape-core", "net-intent", "signals", "copper-solver"]) require(appFile(m + ".js"));
// Every solve ends in the shared conjugate gradient. In this thread it may run for runNow only.
let here = false;
const CS = WaffleCopperSolver, now = (kind, input) => { here = true; try { return WaffleJobs.runNow(kind, input); } finally { here = false; } };
globalThis.WaffleCopperSolver = {...CS, core: {...CS.core, pcg: (...a) => { if (!here) throw Error("The page solved."); return CS.core.pcg(...a); }}};
for (const m of ["pdn", "variants", "thermal", "rules", "ipc2152"]) require(appFile(m + ".js"));
globalThis.WaffleDiagnostics = {performance: null}; // as in the page: the recorder is not loaded
require("../../app/shell/loader-workers/worker-pool.js"); require("../../app/shell/loader-workers/job-host.js");
const P = WafflePDN, S = WaffleStackup, T = WaffleTrace, H = WaffleJobHost;
// How often each thing happened to each type of span: {"job started": 3, "request lost": 1}.
const totals = () => T.rows().reduce((all, {type, counts}) => { for (const name in counts) { const key = type + " " + name; all[key] = (all[key] || 0) + counts[name]; } return all; }, {});

for (const id of ["pdn.rail", "pdn.system", "thermal.currents", "thermal.capacity", "thermal.map"])
  assert.deepEqual(WaffleJobs.wordsOf(id), {name: "analysis", record: "analysis"}, id);
// Three rails: 5V and 3V3 share GND; 1V8 returns over AGND, whose source pad has no copper, so that return is a note.
const rect = (n, x, y, w, h, extra) => ({number: String(n), x, y, w, h, shape: "rect", ...extra});
const def = (id, pads, parameters) => ({id, name: id, footprint: {pads, shapes: []}, ...(parameters ? {parameters} : {})});
const part = (id, ref, d, x, y, pinNets, extra = {}) => ({id, kind: "part", ref, def: d, value: "", x, y, angle: 0, layer: "Top", pinNets, ...extra});
const defs = new Map([def("conn", [rect(1, 0, 0, 2, 2), rect(2, 0, 6, 2, 2)]), def("odd", [rect(1, 0, 0, 2, 2), rect(2, 0, 6, 2, 2, {layer: "Inner 5"})]),
  def("ic", [rect(1, 0, 0, 2, 2), rect(2, 0, 6, 2, 2)], {ThetaJB: "20", ThetaJC: "4", ThetaCA: "16"}), def("cap", [rect(1, 0, 0, 1, 1), rect(2, 0, 6, 1, 1)])].map(d => [d.id, d]));
const RAILS = [["5V", 10, "GND", 3], ["3V3", 40, "GND", 2.5], ["1V8", 70, "AGND", 2]];
function board() {
  const items = [];
  for (const [net, y, ret, amps] of RAILS) items.push(part("j" + net, "J" + net, ret === "AGND" ? "odd" : "conn", 10, y, {1: net, 2: ret}), part("c" + net, "C" + amps * 10, "cap", 70, y, {1: net, 2: ret}, {value: "10uF"}),
    part("u" + net, "U" + net, "ic", 85, y, {1: net, 2: ret}, {parameters: {"Power Dissipation": "1 W"}}), {id: "t" + net, kind: "track", net, layer: "Top", width: 1, points: [[10, y], [85, y]]});
  items.push({id: "g", kind: "track", net: "GND", layer: "Bottom", fill: true, closed: true, width: 0, points: [[2, 2], [98, 2], [98, 60], [2, 60]]});
  for (const x of [10, 85]) for (const y of [16, 46]) items.push({id: "v" + x + y, kind: "via", net: "GND", x, y, diameter: .6, drill: .3});
  items.push({id: "sig", kind: "track", net: "SIG", layer: "Top", width: .2, points: [[10, 85], [30, 85], [30, 80]]}); // its current is an option of the check, not the PDN's
  return {kind: "pcb", id: "b", name: "b", grid: .25, outline: [[0, 0], [100, 0], [100, 90], [0, 90]], notes: [], items, stackup: {version: 1, layers: S.build(["Signal", "Signal"]).layers},
    pdn: P.normalize({temperature: 25, minPitch: .25, nets: RAILS.map(([net, , returnNet, current], i) => ({id: "p" + i, net, voltage: parseFloat(net.replace("V", ".")), source: {ref: "J" + net}, loads: [{ref: "U" + net, current}], returnNet}))})};
}
// Everything of an answer but recorded times.
const same = x => JSON.stringify(x, (k, v) => k === "ms" || k === "phases" ? undefined : ArrayBuffer.isView(v) ? [v.constructor.name, v.length, createHash("sha1").update(new Uint8Array(v.buffer, v.byteOffset, v.byteLength)).digest("hex")]
  : v instanceof Map ? [...v] : v);
const quiet = label => { assert.deepEqual(T.openSpans(), [], label + ": nothing left open"); assert.equal(page.alive(), 0, label + ": no worker left"); };
// A drastic edit of everything the runs read, in place, as the editor makes them.
function edit(doc) {
  for (const i of doc.items) { if (i.points) for (const p of i.points) { p[0] += 7; p[1] *= .5; } i.x += 11; i.layer = "Bottom"; i.width = .2; i.value = "1nF"; i.ref = "Z" + i.ref; if (i.pinNets) i.pinNets = {}; if (i.parameters) i.parameters["Power Dissipation"] = "9 W"; }
  doc.items.length = 4; doc.outline = [[0, 0], [30, 0], [30, 30], [0, 30]]; doc.pdn.nets.length = 1; doc.pdn.nets[0].voltage = 1; doc.stackup.layers.forEach(l => { l.thickness = 1; });
}

const capacityRules = () => { const set = WaffleRules.create(); set.list.push({id: "cc", type: "currentCapacity", name: "Capacity", enabled: true, priority: 1, scope: WaffleDesignQueryRecord.selector("net", "GND"), maxRise: 1, current: 1, method: "ipc2152", source: "both", checkVias: true, checkPads: true}); return set; };
const RUNS = [
  ["pdn.rail", d => ({doc: d, defs, net: d.pdn.nets[0], setup: P.read(d), opts: {includeAC: true}}), 2],
  ["pdn.system", d => ({doc: d, defs, setup: P.read(d), opts: {includeAC: true, autoUpstream: true}}), 5],
  ["thermal.map", d => ({doc: d, defs, setup: WaffleThermal.normalize({pitch: 1})}), 7],
  ["thermal.map", d => ({doc: d, defs, setup: WaffleThermal.normalize({pitch: 1, coupled: true, maxCoupledIter: 3, coupledTolC: .01})}), 24],
  ["thermal.capacity", d => ({doc: d, defs, opts: {source: "both", max_rise: 1, currents: {SIG: 1}}}), 6],
  ["thermal.capacity", d => { d.rules = capacityRules(); return {doc: d, defs, opts: {source: "both"}}; }, 6]
];
async function check([kind, input, requests]) {
  const want = same(now(kind, input(board())));
  const started = () => page.started.length;
  { // one Run: one job, one worker, one end
    const from = started(), before = totals(), doc = board(), run = H.run(kind, input(doc), {revision: "r1"}), said = [];
    run.subscribe(p => said.push(p));
    const {value, revision} = await run.done, after = totals(), gained = name => (after[name] || 0) - (before[name] || 0);
    assert.equal(same(value), want, kind + ": the page answers what MCP answers");
    assert.equal(revision, "r1");
    assert.deepEqual([gained("job started"), gained("job done"), gained("request started"), gained("job worker"), started() - from], [1, 1, requests, 1, 1], kind + ": " + T.tree(run.id));
    assert.ok(said.some(p => p.label && p.detail?.phase), kind + " says what it does"); quiet(kind);
  }
  for (let k = 1; k <= requests; k++) { // an edit, a cancel and a lost worker at every request
    const at = async (doc, act) => { // acts once, when request k has been sent
      const run = H.run(kind, input(doc)), from = page.started.at(-1);
      let acted = false;
      run.subscribe(() => { if (!acted && from.asked.length === k) { acted = true; act(run, from); } });
      try { return await run.done; } finally { assert.ok(acted, kind + " reached request " + k); }
    };
    const edited = board();
    assert.equal(same((await at(edited, () => edit(edited))).value), want, kind + ": an edit during request " + k + " changes nothing in the answer");
    await assert.rejects(at(board(), run => run.cancel()), {message: "Cancelled.", cancelled: true}); quiet(kind + " cancelled at " + k);
    assert.equal(same((await at(board(), (run, w) => w.onerror({}))).value), want, kind + ": a worker lost once at request " + k + " changes nothing"); quiet(kind + " lost at " + k);
  }
}

require("../support/async-suite.cjs")(async () => {
  for (const run of RUNS) await check(run);
  assert.ok(page.started.every(w => !w.source.includes("importScripts(")), "each worker came from the solvers' own text");
  refuse = true; // a page that blocks the solver's own text: the packaged files answer the same
  for (const [kind, input] of RUNS) assert.equal(same((await H.run(kind, input(board())).done).value), same(now(kind, input(board()))), kind + ": the packaged worker answers the same");
  refuse = false; quiet("packaged workers");
  const system = () => [RUNS[1][0], RUNS[1][1](board())];
  assert.match(same(now(...system())), /Return net AGND not analysed: No source pin carries copper of this net\./, "a return that cannot be solved is a note");
  { // a rail that cannot be solved is named, and adds no current: the answer is that of the board without the rail
    const layerless = d => { d.items.find(i => i.id === "j3V3").layer = "Inner 9"; return "No source pin carries copper of this net."; }; // the solver's error
    const sourceless = d => { d.pdn.nets[1].source.ref = "J9"; return "No component J9 on the board."; }; // the plan's
    const fed = () => { // 5V feeds the 3V3 regulator, so 3V3's current is in 5V and in GND
      const d = board(); defs.set("reg", def("reg", [rect(1, 0, 0, 2, 2), rect(2, 0, 6, 2, 2), rect(3, 6, 0, 2, 2)]));
      Object.assign(d.items.find(i => i.id === "j3V3"), {def: "reg", pinNets: {1: "3V3", 2: "GND", 3: "5V"}}); d.items.push({id: "in", kind: "track", net: "5V", layer: "Top", width: 1, points: [[16, 40], [16, 10]]}); return d;
    };
    const bare = r => { const {railsNotSolved, ...summary} = (r.report || r).summary; return same(r.report ? {layers: r.result.layers.map(l => l.t), pdn: r.pdn?.map(p => [p.meta.net, p.power]), summary} : {rows: r.rows, summary}); };
    const maps = [false, true].map(coupled => ["thermal.map", d => ({doc: d, defs, setup: WaffleThermal.normalize({pitch: 1, coupled, maxCoupledIter: 2, coupledTolC: .01})})]);
    for (const [name, doc, spoil] of [["shared return", board, layerless], ["fed rail", fed, sourceless]]) for (const [kind, input] of [...maps, RUNS[4]]) {
      const spoilt = doc(), off = doc(), reason = spoil(spoilt); spoil(off); off.pdn.nets[1].enabled = false;
      const label = kind + ", " + name + ": ", all = now(kind, input(doc())), left = now(kind, input(off)), lost = await H.run(kind, input(spoilt)).done.then(r => r.value), summary = (lost.report || lost).summary;
      assert.equal(same(lost), same(now(kind, input(spoilt))), label + "the page answers what MCP answers");
      assert.notEqual(bare(left), bare(all), label + "the rail counts when it is solved");
      assert.equal(bare(lost), bare(left), label + "a rail that is not solved adds nothing");
      assert.deepEqual(summary.railsNotSolved, [{net: "3V3", reason}]);
      assert.ok((lost.report || lost).notes.includes("PDN 3V3: " + reason), label + "the reason is a note");
      assert.equal((all.report || all).summary.railsNotSolved, undefined, label + "nothing is said when all rails are solved");
    }
    const none = board(); for (const net of ["5V", "3V3", "1V8"]) none.items.find(i => i.id === "j" + net).layer = "Inner 9";
    assert.deepEqual(now(...[maps[0][0], maps[0][1](none)]).report.summary.railsNotSolved.map(r => r.net).sort(), ["1V8", "3V3", "5V"], "a board on which no rail is solved still has its parts' heat");
    quiet("rails not solved");
  }
  { // what a run makes of the solver's own refusals
    const drive = (kind, input, solve) => { let act = WaffleJobs.start(kind, input); here = true; try { while (act.do === "ask") { let reply; try { reply = {value: solve(act.request)}; } catch (error) { reply = {error}; } act = WaffleJobs.answer(act.id, act.request.id, reply); } } finally { here = false; } if (act.state !== "done") throw act.error; return act.value; };
    const cores = {"pdn.solve": P.core, "thermal.solve": WaffleThermal.core()};
    let k = 0;
    const map = drive("thermal.map", RUNS[2][1](board()), r => { if (++k === 2) throw Error("Too many cells."); return cores[r.work].compute(r.input); });
    assert.deepEqual([map.report.summary.pdnPower, map.report.summary.railsNotSolved.map(r => r.net + ": " + r.reason).sort()], [0, ["1V8: Too many cells.", "3V3: Too many cells.", "5V: Too many cells."]], "a supply the solver refuses: the other rails' currents include its own, so none is used");
    let read = 0;
    const rail = drive("pdn.rail", RUNS[0][1](board()), r => { const value = P.core.compute(r.input), {power} = value; return Object.defineProperty(value, "power", {enumerable: true, get() { if (!read++) throw Error("no sweep"); return power; }}); });
    assert.equal(rail.ac, null); assert.ok(rail.report.notes.includes("AC analysis not completed: no sweep"), "an AC sweep that fails is a note, and the drop stands");
    const unread = board(); let reads = 0; Object.defineProperty(unread.items.find(i => i.id === "c5V"), "value", {enumerable: true, get() { reads++; throw Error("no value"); }}); // read for AC only
    const bare = now("pdn.rail", RUNS[0][1](unread)); assert.ok(reads); assert.equal(bare.ac, null); assert.ok(bare.report.notes.includes("AC analysis not completed: no value"), "and so is a board that AC cannot read");
    quiet("refusals");
  }
  { // every solve of the PDN dies: the run fails, and does not finish without its losses
    const run = H.run(...system());
    run.subscribe(() => page.started.at(-1).asked.length && page.started.at(-1).onerror?.({}));
    await assert.rejects(run.done, /stopped twice/); quiet("every worker dies");
  }
  await Promise.all(page.started.map(w => w.ended));
  page.restore();
  console.log("analysis jobs: the page solves nothing and equals MCP; edits, cancels and lost workers OK on " + page.started.length + " threads");
}, {exit: true});
