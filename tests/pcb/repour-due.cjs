"use strict";
// Repour All fills the pours that are due (polygon-pour.js dueSteps), Force Repour All every pour:
//   - over random edits, Undo and Redo, on the worker pool, without one, outside the editor and with
//     live pours on, the copper is byte for byte that of a full repour (regions, their order and
//     grids, signatures, copper bases), and the pours left out were neither solved nor replaced;
//   - what makes a pour due: its own inputs, a chain of earlier pours, a failed or missing fill,
//     artwork it covers, copper only its signature reads, copper of a pour that moved away;
//   - an edit, an Undo and a cancel during a run; what the speculative run solves;
//   - on a board of two layer stacks: seams, holes that cross them, holes without a land, cutouts and the outline;
//   - much artwork under the pours is looked at in slices, once for all the pours;
//   - Force Repour All heals copper that is wrong although its signature is current, also a wrong stored
//     box, and fills nothing (no undo step) where every pour is shelved.
// Run: scripts/test-jsc.sh repour-due   (ATRIUM_ENGINE=wasm|js picks the core) or node.
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
const {board, edit, defs, rnd, pick, rect} = require("./repour-incremental.cjs");
for (const name of ["copper", "pour-manager", "stackup", "viastack", "board-shape", "rigid-flex"]) require(appFile(name + ".js"));
const flexBoard = require("./support/region-board.cjs");
const PP = WafflePolygonPour, U = WaffleUndoStore, C = WafflePCBPours, core = PP._internal.core;
const CURRENT = "Polygon pours are up to date. Force repour all fills them again.";
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const sorted = ids => [...ids].sort();
const via = (id, x, y, net) => ({id, kind:"via", x, y, net, diameter:.6, drill:.3, layer:"Multi"});
const pour = (id, net, pourIndex, box, more) => PP.make(rect(...box), {id, net, layer:"Top", pourIndex, removeDeadCopper:false, ...more});

// An editor on the real undo store. What a run solves and fills is read from its progress display.
let runs = [], gate = null, onSolve = null;
globalThis.WafflePourAnim = {
  begin(o) { runs.push({ids:o.ids, solving:new Set()}); return true; },
  solving(token, id) { runs.at(-1).solving.add(id); onSolve?.(id); }
};
const pool = {size:3, available:true, jobs:0, stats:() => ({workerMs:0}), run(task) {
  const delay = 7 * ++pool.jobs % 3;
  let stop;
  const answer = new Promise((ok, no) => {
    stop = () => no(Object.assign(Error("cancelled"), {cancelled:true}));
    const go = () => setTimeout(() => { try { ok(core.solve(task)); } catch (e) { no(e); } }, delay);
    if (gate) gate.then(go); else go();
  });
  return Object.assign(answer, {cancel:stop});
}};
function editor(doc, {pooled = true, live = "manual"} = {}) {
  PP.live.reset(); PP.reuse.clear(); PP.reuse.journal(null); PP.tiles.enable(false); PP.speculation.setMode("off");
  globalThis.WaffleWorkerPool = {get:() => pooled ? pool : null, find:() => pooled ? pool : null};
  const project = {format:"atrium", name:"P", library:[], documents:[doc]}, past = [], future = [], listeners = new Set();
  let revision = 0;
  U.reset(); U.touch(project); U.sync();
  const emit = source => { revision++; for (const f of listeners) f({source}); };
  const host = {said:[], project:() => project, doc:() => doc, defs:() => defs, revision:() => revision, info(m) { host.said.push(m); },
    on() {}, onEdit:f => listeners.add(f), registerAction() {},
    edit(fn) { U.checkpoint(past, future, U.mark(project)); fn(); U.record(project); emit(); },
    derive(fn) { fn(); U.record(project); emit("pours"); },
    jump(step) { if (!U.jump(past, future, U.mark(project), step)) return false; emit("undo"); return true; },
    get undoSteps() { return past.length; },
    // The command, with what it filled and solved.
    async repour(options = {}) {
      runs = [];
      let steps = 0;
      const before = host.said.length, result = await PP.repour(doc, defs, {project, ...options}, fn => {
        const depth = past.length; host.edit(fn); steps += past.length - depth;
      }, host.info);
      assert.equal(steps, result ? 1 : 0, "one undo step");
      const filled = result ? Object.keys(result.stats.polygons) : [];
      if (result && runs.length) {
        assert.equal(runs.length, 1, "one display");
        assert.ok([...runs[0].solving].every(id => filled.includes(id) || result?.failed.some(f => f.id === id)), "solved only what it filled");
      }
      return {result, filled, shown:runs[0]?.ids, said:host.said.slice(before)};
    }};
  if (live) { PP.live.setMode(live); PP.live.attach(host); } else PP.live.setMode("manual");
  return host;
}
const settled = async H => { for (let k = 0; k < 4000 && (PP.live.busy || PP.stale(H.doc(), defs, {project:H.project()}).length); k++) await wait(1); };

// Everything a repour stores of the board's copper. A repour that solves every pour from nothing gives `full`.
const stored = (d, pours = d.pcbDrawing.pours) => ({drawing:JSON.stringify(pours),
  grids:pours.map(r => C.copperOf(r)?.runs.map(run => run.frame)), signatures:d.pcbDrawing.pourSignatures, version:d.pcbDrawing.pourSignatureVersion,
  unverified:WaffleCopper.unverified(d.pcbDrawing) || [], stamp:d.sourcePourSignature, basis:PP.polygons(d).filter(i => i.copperBasis).map(i => [i.id, i.copperBasis])});
function full(H) {
  const project = Waffle.clone(H.project()), d = project.documents[0];
  d.pcbDrawing ||= {pours:[]};
  d.pcbDrawing.pours = d.pcbDrawing.pours.filter(r => r.polygon == null);
  for (const k of ["pourSignatures", "pourSignatureVersion", "pourUnverified"]) delete d.pcbDrawing[k];
  for (const i of d.items) delete i.copperBasis;
  assert.deepEqual(PP.apply(d, defs, {project, reuse:false}).failed, []);
  return stored(d);
}
// (While all pours are current nothing is written: what a deleted or shelved pour leaves goes with the next
// fill, and the board's stamp and signature table are of the last one. Each pour's copper basis has its signature.)
function exact(H, label, poured = true, want = full(H)) {
  const d = H.doc(), ids = new Set(PP.polygons(d).map(p => p.id));
  const now = poured ? stored(d) : {...stored(d, d.pcbDrawing.pours.filter(r => r.polygon == null || ids.has(r.polygon))),
    signatures:want.signatures, stamp:want.stamp};
  assert.deepEqual(now, want, label);
  assert.deepEqual(PP.stale(H.doc(), defs, {project:H.project()}), [], label + ": nothing stays stale");
}
// The pours a run has at least to fill: the stale ones and what depends on them (pourDependencies).
function closure(H) {
  const d = H.doc(), list = PP.polygons(d), due = new Set(PP.stale(d, defs, {project:H.project()}));
  const deps = PP.pourDependencies(d, defs, list, {project:H.project()}, d.pcbDrawing?.pours);
  list.forEach((p, j) => { if (deps[j].some(i => due.has(list[i].id))) due.add(p.id); });
  return due;
}

// ---- random edits
// The pours of repour-incremental's board, and a second group of pours away from them.
function wide(variant) {
  const d = board(variant);
  d.outline = rect(0, 0, 80, 26);
  for (let k = 0; k < 12; k++) d.items.push(via("w" + k, 44 + rnd() * 34, 2 + rnd() * 22, pick(["GND", "VCC", "S1"])));
  const add = (id, net, layer, pourIndex, ...box) => d.items.push(PP.make(rect(...box), {id, net, layer, pourIndex}));
  add("w-ground", "GND", "Top", 10, 43, 1, 61, 25); add("w-supply", "VCC", "Top", 11, 55, 1, 66, 25);
  add("w-near", "S1", "Top", 12, 67.6, 1, 78, 12); add("w-other", "+5V", "Top", 13, 70, 16, 78, 25);
  add("w-back", "GND", "Bottom", 14, 43, 1, 60, 25); add("w-back2", "S1", "Bottom", 15, 64, 1, 78, 25);
  return d;
}
function change(d) {
  const r = rnd(), pours = d.items.filter(i => i.kind === "polygon" && !i.cutout), p = pick(pours);
  if (r < .45) { edit(d, () => {}, null); return; }
  if (r < .5) {
    // Copper without a pour (an import's artwork), often within a pour of its net, which then takes its place.
    const g = pick(d.pcbDrawing?.pours || []), net = pick(["GND", "VCC", "S1", "S2"]), x = 2 + rnd() * 72, y = 2 + rnd() * 20;
    if (g?.polygon && rnd() < .7) { const [a, b, X, Y] = g.bounds, u = a + rnd() * (X - a), v = b + rnd() * (Y - b); d.pcbDrawing.pours.unshift(C.region([rect(u, v, u + .3, v + .3)], g.layer, g.net)); }
    else if (g) d.pcbDrawing.pours.unshift(C.region([rect(x, y, x + 1.5, y + 1)], pick(["Top", "Bottom"]), net));
    return;
  }
  if (r < .65) { const v = d.items.find(i => i.id === "w" + Math.floor(rnd() * 12)); if (v) { v.x += rnd() - .5; v.y += rnd() - .5; } return; }
  if (r < .72) { WafflePourManager.shelve(d, [p.id], !p.shelved); return; }
  if (r < .78) { WafflePourManager.move(d, [p.id], rnd() < .5 ? -1 : 1); return; }
  if (r < .84) { p.net = pick(["GND", "VCC", "S1", ""]); return; }
  if (r < .88) { p.layer = p.layer === "Top" ? "Bottom" : "Top"; return; }
  if (r < .94) { const dx = 4 * (rnd() - .5); p.points = p.points.map(q => [q[0] + dx, q[1]]); return; }
  if (r < .97 && pours.length > 9) { d.items.splice(d.items.indexOf(p), 1); d.pcbDrawing.pours = d.pcbDrawing.pours.filter(g => g.polygon !== p.id); return; }
  const x = 44 + rnd() * 24; d.items.push(PP.make(rect(x, 4, x + 8, 12), {net:pick(["VCC", "S2"]), layer:pick(["Top", "Bottom"]), pourIndex:Math.floor(rnd() * 16)}));
}
const artwork = pours => pours.filter(r => r.polygon == null).length;
async function random(label, steps, options) {
  const tally = {steps:0, current:0, pours:0, filled:0, beyond:0};
  for (const variant of [0, 1, 2]) {
    const H = editor(wide(variant), options);
    await H.repour();
    for (let k = 0; k < steps; k++) {
      const what = label + ", board " + variant + ", step " + k;
      if (rnd() < .2) H.jump(rnd() < .7 ? -1 : 1); else H.edit(() => change(H.doc()));
      if (rnd() < .2) H.edit(() => change(H.doc()));
      const before = (H.doc().pcbDrawing?.pours || []).slice(), want = full(H), due = options?.live === "live" ? null : closure(H);
      const {filled, shown, said} = await H.repour();
      if (options?.live === "live") { await settled(H); exact(H, what, false, want); tally.steps++; continue; }
      exact(H, what, filled.length, want);
      const kept = before.filter(r => r.polygon != null && !filled.includes(r.polygon) && H.doc().items.some(i => i.id === r.polygon && !i.shelved));
      assert.ok(kept.every(r => H.doc().pcbDrawing.pours.includes(r)), what + ": a pour left out keeps its regions");
      assert.ok([...due].every(id => filled.includes(id)), what + ": the closure is filled");
      if (!filled.length) { assert.deepEqual(said, [CURRENT], what); tally.current++; }
      else if (!due.size) assert.ok(artwork(H.doc().pcbDrawing.pours) < artwork(before), what + ": filled only to take the place of artwork");
      if (filled.length && shown) assert.deepEqual(sorted(shown), sorted(filled), what + ": the display shows the pours filled");
      tally.steps++; tally.pours += PP.polygons(H.doc()).length; tally.filled += filled.length; tally.beyond += filled.filter(id => !due.has(id)).length;
    }
  }
  if (tally.pours) assert.ok(tally.filled < .8 * tally.pours && tally.beyond < .2 * tally.filled, label + ": " + JSON.stringify(tally));
  console.log("repour-due: " + label + " " + JSON.stringify(tally));
}

// ---- one reason at a time
const pad = (id, net, x, y, w) => ({id, kind:"pad", net, layer:"Top", shape:"rect", x, y, w, h:w});
function sheet(...items) {
  const d = Waffle.sheet("pcb", "Due");
  d.outline = rect(0, 0, 92, 40);
  d.items = items;
  return d;
}
const get = (H, id) => H.doc().items.find(i => i.id === id);
// Three pours of falling priority, each clearing the one before, and one apart.
const chain = () => sheet(pad("a", "GROUND", 41.7, 19, 2.6), pad("b", "SUPPLY", 48, 19, 2.2), pad("c", "CONTROL", 61, 18, 2.1), pad("d", "ISOLATED", 81, 18, 2.8),
  pour("early", "GROUND", 0, [2, 2, 42, 34], {clearance:.23, reliefAirGap:.12}), pour("direct", "SUPPLY", 1, [15, 8, 58, 31], {clearance:.23}),
  pour("tail", "CONTROL", 2, [43.3, 4, 69, 33], {clearance:.23}), pour("apart", "ISOLATED", 3, [75, 4, 89, 33]));

async function reasons() {
  {
    const H = editor(chain());
    assert.deepEqual((await H.repour()).filled, ["early", "direct", "tail", "apart"], "never poured");
    H.edit(() => { get(H, "early").reliefAirGap = .85; });
    assert.deepEqual(PP.stale(H.doc(), defs, {project:H.project()}), ["early"], "only the first pour reads stale");
    assert.deepEqual((await H.repour()).filled, ["early", "direct", "tail"], "the chain after it");
    exact(H, "a chain");
    H.edit(() => { get(H, "d").x += .5; });
    assert.deepEqual((await H.repour()).filled, ["apart"], "no chain");
    exact(H, "one pour");
    // A failed pour is tried again each time, with what depends on it.
    H.edit(() => { get(H, "early").reliefAirGap = .4; });
    const solve = core.solve, S = PP._internal.prepare(H.doc(), defs, get(H, "early"), {project:H.project()}).task;
    const old = H.doc().pcbDrawing.pours.slice();
    core.solve = t => { if (t.K === S.K && JSON.stringify(t.shapes[0]?.ring) === JSON.stringify(S.shapes[0].ring)) throw Error("synthetic failure"); return solve(t); };
    try {
      for (let k = 0; k < 2; k++) {
        const {result, said} = await H.repour();
        assert.deepEqual([result.failed.map(f => f.id), result.blocked], [["early"], ["direct", "tail"]], "tried, and what depends on it kept");
        assert.match(said.at(-1), /early|GROUND/);
        assert.ok(old.every(r => H.doc().pcbDrawing.pours.includes(r)), "the copper before the failure stays");
      }
    } finally { core.solve = solve; }
    assert.deepEqual((await H.repour()).filled, ["early", "direct", "tail"], "tried again");
    exact(H, "after a failure");
    // Failed, and then an Undo takes back the run and what made it stale: its copper is the one from before.
    H.edit(() => { get(H, "early").reliefAirGap = .5; });
    core.solve = () => { throw Error("synthetic failure"); };
    try { await H.repour(); } finally { core.solve = solve; }
    assert.deepEqual(Object.keys(PP.failures(H.doc())), ["early"]);
    H.jump(-1); H.jump(-1);
    assert.deepEqual([PP.failures(H.doc()), PP.stale(H.doc(), defs, {project:H.project()})], [{}, []]);
    exact(H, "a failure undone");
    assert.deepEqual((await H.repour()).said, [CURRENT]);
    // A pour never poured, ahead of all but one of the others.
    H.edit(() => { H.doc().items.push(pour("new", "NEW", .5, [30, 10, 50, 20])); });
    assert.deepEqual((await H.repour()).filled, ["new", "direct", "tail"], "a new pour and the pours after it");
    exact(H, "a new pour");
  }
  // The copper of a pour that moved away still stands where a later pour reads it.
  {
    const H = editor(sheet(via("v", 9, 5, "SIG"), pour("one", "GND", 0, [1, 1, 14, 10]), pour("two", "VCC", 1, [8, 1, 30, 10])));
    await H.repour();
    H.edit(() => { get(H, "one").points = rect(60, 20, 70, 30); });
    assert.deepEqual(PP.stale(H.doc(), defs, {project:H.project()}), ["one"]);
    assert.deepEqual((await H.repour()).filled, ["one", "two"], "a pour moved away");
    exact(H, "a pour moved away");
  }
  // As far apart as only a signature reads (below), and the first one moves away: its old copper still counts.
  {
    const H = editor(sheet(via("v", 9, 5, "SIG"), pour("one", "GND", 0, [1, 1, 10, 10]), pour("two", "VCC", 1, [11.4, 1, 20, 10])));
    await H.repour();
    H.edit(() => { get(H, "one").points = rect(60, 20, 70, 30); });
    assert.deepEqual((await H.repour()).filled, ["one", "two"], "a pour moved out of a signature");
    exact(H, "a pour moved out of a signature");
  }
  // Two pours too far apart for one to clear the other, near enough for its signature to read it.
  {
    const H = editor(sheet(via("v", 9, 5, "SIG"), pour("one", "GND", 0, [1, 1, 10, 10]), pour("two", "VCC", 1, [11.4, 1, 20, 10])));
    await H.repour();
    assert.deepEqual(PP.pourDependencies(H.doc(), defs, PP.polygons(H.doc()), {project:H.project()}), [[], []], "neither clears the other");
    const signature = H.doc().pcbDrawing.pourSignatures.two;
    H.edit(() => { get(H, "one").points = rect(1, 1, 9.9, 10); });
    await H.repour();
    assert.notEqual(H.doc().pcbDrawing.pourSignatures.two, signature, "the second pour's signature read the first one's copper");
    exact(H, "a signature alone");
    assert.deepEqual((await H.repour()).said, [CURRENT]);
  }
  // Imported copper: a pour takes the place of artwork it covers, and the pours of other nets clear the rest.
  {
    const H = editor(chain());
    await H.repour();
    const under = C.region([rect(80, 25, 84, 28)], "Top", "ISOLATED"), beside = C.region([rect(84, 35.5, 88, 38.5)], "Top", "OTHER");
    H.edit(() => { H.doc().pcbDrawing.pours.unshift(under, beside); });
    const {filled} = await H.repour();
    assert.ok(filled.includes("apart") && filled.length < 4, "the pour over the artwork, not every pour: " + filled);
    exact(H, "artwork");
    assert.deepEqual(H.doc().pcbDrawing.pours.filter(r => r.polygon == null), [beside]);
    assert.deepEqual((await H.repour()).said, [CURRENT]);
    // The tracks of a hatched import go when their pour is filled, so every pour is.
    H.edit(() => {
      H.doc().items.push({id:"hatch", kind:"track", layer:"Top", net:"ISOLATED", width:.2, points:[[78, 10], [86, 10]], sourcePour:"apart"});
      get(H, "apart").reliefAirGap = .5;
    });
    assert.equal((await H.repour()).filled.length, 4, "imported pour tracks");
    assert.equal(get(H, "hatch"), undefined);
  }
}

// Artwork under every pour: the check gives the page its turns, and looks at each piece of artwork once.
async function manyPieces() {
  const boxes = Array.from({length:12}, (_, k) => [1 + 7.5 * k, 1, 8 + 7.5 * k, 35]);
  const H = editor(sheet(...boxes.map((box, k) => pour("p" + k, "N" + k, k, box))));
  await H.repour();
  const art = Array.from({length:240}, (_, k) => {
    const [x, y] = boxes[k % 12], u = x + 2.5 + (k / 12 | 0) % 5 * .4, v = y + 1 + (k / 60 | 0) * 7;
    return C.region([rect(u, v, u + .3, v + .3)], "Top", "N" + k % 12);
  });
  H.edit(() => { H.doc().pcbDrawing.pours.unshift(...art); });
  // A clock on which every step fills its slice: the turns are the steps. Each turn reads the revision.
  const clock = performance.now, {revision, info} = H;
  let turns = 0, before = null, t = clock.call(performance);
  Object.defineProperty(performance, "now", {value:() => t += 7, configurable:true, writable:true});
  H.revision = () => { turns++; return revision(); };
  H.info = message => { before ??= turns; info(message); };
  try { assert.equal((await H.repour()).filled.length, 12, "every pour covers artwork"); }
  finally { Object.defineProperty(performance, "now", {value:clock, configurable:true, writable:true}); Object.assign(H, {revision, info}); }
  assert.ok(before > art.length, "a turn for each piece of artwork before the run: " + before);
  assert.ok(turns - before > art.length, "and in the commit's plan: " + (turns - before));
  assert.equal(artwork(H.doc().pcbDrawing.pours), 0);
  exact(H, "many pieces of artwork");
}

// ---- a run under way
async function during() {
  const H = editor(chain());
  await H.repour();
  const held = async (first, then, check) => {
    let open; gate = new Promise(resolve => { open = resolve; });
    H.edit(first);
    const solving = new Promise(resolve => { onSolve = resolve; }), abort = new AbortController(), run = H.repour({signal:abort.signal});
    await solving; onSolve = null;
    const steps = H.undoSteps;
    await then(abort);
    open(); gate = null;
    return check(await run, steps);
  };
  await held(() => { get(H, "d").x -= .3; }, () => H.edit(() => { get(H, "early").reliefAirGap = .3; }), () => exact(H, "an edit during the run"));
  assert.ok(PP.reuse.last.restarts >= 1);
  const before = stored(H.doc());
  await held(() => { get(H, "early").reliefAirGap = .6; }, () => H.jump(-1), () => {
    assert.deepEqual(stored(H.doc()), before, "an Undo during the run leaves the copper before the edit");
    assert.equal(H.said.at(-1), CURRENT);
  });
  await held(() => { get(H, "early").reliefAirGap = .7; }, abort => abort.abort(), (run, steps) => {
    assert.equal(run.result, undefined, "a cancelled run stores nothing");
    assert.equal(H.undoSteps, steps);
    assert.deepEqual(PP.stale(H.doc(), defs, {project:H.project()}), ["early"]);
  });
  await H.repour(); exact(H, "after a cancel");
  // The run ahead of the command solves what the command will.
  H.edit(() => { get(H, "early").reliefAirGap = .5; });
  PP.speculation.setMode("always");
  const {solved, pours} = PP.reuse.stats;
  assert.equal(await PP.speculation.run("submenu"), true);
  assert.deepEqual([PP.reuse.stats.solved - solved, PP.reuse.stats.pours - pours], [3, 3], "the three pours of the chain");
  const jobs = pool.jobs;
  assert.deepEqual((await H.repour()).filled, ["early", "direct", "tail"]);
  assert.equal(pool.jobs, jobs, "nothing is solved twice");
  exact(H, "after speculation");
}

// ---- Force Repour All
async function force(label, options) {
  const H = editor(chain(), options), d = H.doc();
  await H.repour();
  const good = stored(d);
  // Wrong copper that reads as current: its signature and copper basis are right, and the reuse book holds it too.
  const damage = () => {
    const at = d.pcbDrawing.pours.findIndex(r => r.polygon === "apart"), was = d.pcbDrawing.pours[at];
    const wrong = C.region([rect(76, 5, 80, 9)], "Top", "ISOLATED", {polygon:"apart", links:was.links});
    H.edit(() => {
      d.pcbDrawing.pours = d.pcbDrawing.pours.with ? d.pcbDrawing.pours.with(at, wrong) : d.pcbDrawing.pours.map((r, k) => k === at ? wrong : r);
      get(H, "apart").copperBasis = PP.copperBases(d, d.pcbDrawing.pourSignatures, ["apart"]).get("apart");
    });
    for (const e of [PP._internal.keptState().REUSE.byDocument.get(d)?.get("apart")]) if (e) Object.assign(e, {regions:[wrong], saved:[[C.dataKey(wrong), wrong.links, wrong.arcs, wrong.bounds]]});
    assert.deepEqual(PP.stale(d, defs, {project:H.project()}), [], label + ": the damage reads as current");
    return wrong;
  };
  const wrong = damage();
  assert.deepEqual((await H.repour()).said, [CURRENT]);
  H.edit(() => { get(H, "early").reliefAirGap = .3; });
  assert.deepEqual((await H.repour()).filled, ["early", "direct", "tail"]);
  assert.ok(d.pcbDrawing.pours.includes(wrong), label + ": Repour All leaves the damage");
  const steps = H.undoSteps, {filled} = await H.repour({force:true});
  assert.deepEqual(filled, ["early", "direct", "tail", "apart"], label + ": every pour");
  exact(H, label + ": healed");
  H.jump(-1);
  assert.equal(H.undoSteps, steps, "one undo step");
  assert.equal(JSON.stringify(d.pcbDrawing.pours.find(r => r.polygon === "apart")), JSON.stringify(wrong), label + ": Undo brings back what was there");
  H.jump(1);
  exact(H, label + ": Redo");
  assert.equal((await H.repour({force:true})).filled.length, 4, label + ": every pour again, though all are current");
  H.edit(() => { get(H, "early").reliefAirGap = .12; });
  await H.repour();
  assert.deepEqual(stored(d), good, label);
  // A stored box that is not its copper's: the pour is filled again to the same copper, and the pours after it read the right box.
  H.edit(() => { d.pcbDrawing.pours = d.pcbDrawing.pours.map(r => r.polygon === "early" ? {...JSON.parse(JSON.stringify(r)), bounds:[80, 30, 81, 31]} : r); });
  await H.repour({force:true});
  exact(H, label + ": a wrong box");
  assert.deepEqual(stored(d), good, label + ": a wrong box");
  // Every pour shelved: nothing to fill, for either command.
  H.edit(() => WafflePourManager.shelve(d, null, true));
  const depth = H.undoSteps;
  for (const options of [{force:true}, {}]) assert.deepEqual((await H.repour(options)).said, ["This board has no poured polygons (shelved and cutout polygons do not pour)."], label);
  assert.equal(H.undoSteps, depth, label + ": no undo step");
}

// ---- a board of two layer stacks
// What a pour reads of the regions, of a hole's region, of a plated hole without a land and of the board's edge makes it due.
async function stacks(steps) {
  const {via:hole, pad:land, track, pour:area, rect:box} = flexBoard;
  const items = () => [hole("v1", 12, 8, {}, "GND"), hole("v2", 29, 14, {}, "SIG"), hole("v3", 45, 20, {}, "VCC"), land("bare", 20, 22, {w:.6, h:.6}, "GND"), land("p1", 40, 8, {}, "SIG"),
    track("t1", "Inner 1", "SIG", [[8, 18], [52, 18]]),
    area("top", "Top", "GND", box(1, 1, 35, 29), {pourIndex:0}), area("in1", "Inner 1", "GND", box(1, 1, 38, 29), {pourIndex:1}), area("in1b", "Inner 1", "VCC", box(30, 3, 59, 27), {pourIndex:2}),
    area("in2", "Inner 2", "VCC", box(2, 2, 58, 28), {pourIndex:3}), area("back", "Bottom", "SIG", box(3, 3, 20, 20), {pourIndex:4})];
  const make = () => { const b = flexBoard.board(items(), {library:[]}); return {b, H:editor(b.d)}; };
  const seam = (d, to) => { const at = Math.max(...d.stackup.regions[0].points.map(q => q[0])); flexBoard.moveSeam({d}, at, to); };
  // One edit at a time, so each has to be seen by itself.
  const one = [["the seam", d => seam(d, 26)], ["a hole over the seam", d => { d.items[1].x = 31.5; }], ["a hole without a land", d => { d.items[3].x += 1; }],
    ["its land grows", d => { d.items[3].w = d.items[3].h = 1.4; }], ["the board's edge", d => { d.outline = box(0, 0, 60, 28.4); }],
    ["a cutout beside a pour", d => { d.outline = [[0, 0], [60, 0], [60, 30], [22, 30], [22, 28.7], [20, 28.7], [20, 30], [0, 30]]; }]];
  for (const [what, change] of one) {
    const {H} = make();
    await H.repour(); exact(H, what + ", before");
    H.edit(() => change(H.doc()));
    const want = full(H), {filled} = await H.repour();
    assert.ok(filled.length, what + " makes a pour due");
    exact(H, what, true, want);
    assert.deepEqual((await H.repour()).filled, [], what + ": then nothing is due");
  }
  const {H} = make(); await H.repour();
  let filled = 0, pours = 0;
  for (let k = 0; k < steps; k++) {
    H.edit(() => {
      const d = H.doc(), r = rnd(), i = d.items[Math.floor(rnd() * 5)];
      if (r < .2) seam(d, 24 + Math.round(rnd() * 14));
      else if (r < .7) { i.x = 4 + rnd() * 52; i.y = 4 + rnd() * 22; }
      else if (r < .8) i.net = pick(["GND", "VCC", "SIG"]);
      else if (r < .9 && i.kind === "pad") i.w = i.h = pick([.6, 1.2]);
      else d.outline = box(0, 0, 60, 29 + rnd());
    });
    const want = full(H), run = await H.repour();
    exact(H, "two stacks, step " + k, run.filled.length, want);
    filled += run.filled.length; pours += 5;
  }
  assert.ok(filled < pours, "not every pour each time");
  console.log("repour-due: two stacks " + JSON.stringify({steps, pours, filled}));
}

async function main() {
  await reasons();
  await stacks(24);
  await manyPieces();
  await during();
  await force("Force Repour All on the pool");
  await force("Force Repour All without a pool", {pooled:false});
  await force("Force Repour All outside the editor", {live:null});
  await random("on the pool", 26);
  await random("without a pool", 6, {pooled:false});
  await random("outside the editor", 8, {live:null});
  await random("live pours on", 8, {live:"live"});
}
require("../support/async-suite.cjs")(main, {exit:true});
