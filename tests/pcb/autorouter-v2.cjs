"use strict";
// Autorouter engine v2 and fanout v2. Run: scripts/test-jsc.sh autorouter-v2 (or node tests/pcb/autorouter-v2.cjs)
const assert = require("node:assert/strict");
for (const f of ["stackup", "viastack", "length-tuning", "router", "diffpair"]) { try { require(require("../support/app-source-paths.cjs").appFile(f + ".js")); } catch { /* optional */ } }
const H = require("./autorouter.cjs");
require("../../app/packages/pcb-autorouter/fanout.js");
require("../../app/packages/query/query.js");
require("../../app/packages/pcb-stackup/hdi.js");
require("../../app/packages/pcb-autorouter/autorouter-v2.js");
require("./autorouter-bench-boards.js");
const A = globalThis.Waffle, AR = globalThis.WaffleAutorouter, V2 = globalThis.WaffleAutorouterV2, F = globalThis.WaffleFanout, C = globalThis.WaffleConnectivity, B = globalThis.WaffleBenchBoards;
const now = () => (typeof performance !== "undefined" ? performance.now() : Date.now());
const tests = [];
const test = (name, fn) => tests.push({name, fn});
const sample = () => { const p = WaffleParts.example(), b = p.documents[1], defs = new Map(p.library.map(d => [d.id, d])); return {p, b, defs}; };
function applyCheck(d, defs, plan, project) {
  const before = new Set(d.items.map(i => i.id)), shorts0 = C.inspect(d, defs).shorts.length;
  V2.applyPlan(d, plan);
  const fresh = new Set(d.items.filter(i => !before.has(i.id)).map(i => i.id));
  const conn = C.inspect(d, defs);
  return {fresh, violations: H.clearanceViolations(d, defs, fresh, project), outside: H.outsideOutline(d, fresh, 0), shorts: conn.shorts.length - shorts0, airwires: conn.airwires.length};
}
// Drilled holes closer than the hole-to-hole gap (vias of the plan against every hole).
function holeViolations(d, defs, fresh, gap) {
  const holes = [];
  for (const i of d.items) {
    if (i.kind === "via" && i.drill > 0) holes.push({x: i.x, y: i.y, r: i.drill / 2, id: i.id, fresh: fresh.has(i.id), from: i.fromLayer, to: i.toLayer});
    if (i.kind === "part") for (const p of defs.get(i.def)?.footprint?.pads || []) if (p.drill > 0) { const c = A.world([p.x, p.y], i); holes.push({x: c[0], y: c[1], r: p.drill / 2}); }
  }
  const out = [];
  for (let i = 0; i < holes.length; i++) for (let j = i + 1; j < holes.length; j++) {
    const a = holes[i], b = holes[j];
    if (!a.fresh && !b.fresh) continue;
    if (a.from && b.from && a.from !== b.from && a.to !== b.to) continue; // stacked microvias in different dielectrics
    if (Math.hypot(a.x - b.x, a.y - b.y) < a.r + b.r + gap - 1e-6) out.push([a.id, b.id]);
  }
  return out;
}

test("routes the sample completely as a proposal: DRC clean, existing copper untouched", () => {
  const {p, b, defs} = sample();
  const keep = b.items.filter(i => i.kind === "track" && i.net === "VIN");
  b.items = b.items.filter(i => !(i.kind === "track" || i.kind === "via") || i.net === "VIN");
  const snapshot = JSON.stringify(keep);
  const total = C.inspect(b, defs).airwires.length;
  const plan = V2.routeBoard(b, defs, {project: p});
  assert.equal(plan.report.engine, "v2");
  assert.equal(plan.report.proposal, true);
  assert.equal(plan.remove.length, 0);
  for (const item of plan.add) assert.ok(["track", "via"].includes(item.kind) && item.id && item.net);
  assert.ok(!plan.add.some(i => i.net === "VIN"));
  const r = applyCheck(b, defs, plan, p);
  assert.equal(plan.report.routed, total);
  assert.deepEqual(r.violations, []); assert.deepEqual(r.outside, []); assert.equal(r.shorts, 0); assert.equal(r.airwires, 0);
  assert.equal(JSON.stringify(b.items.filter(i => keep.some(k => k.id === i.id))), snapshot);
  // Quality: every segment at 0/45/90 degrees, no acute corners; the change list names each net.
  assert.equal(plan.report.quality.oct45, 1);
  assert.equal(plan.report.quality.acute, 0);
  assert.ok(plan.report.changes.length > 0 && plan.report.changes.every(c => c.net));
  A.validate(p);
});
test("rank complete two-terminal alternatives around fixed copper before presenting the proposal", () => {
  const d = A.sheet("pcb", "Two-layer obstacle board");
  d.outline = [[0, 0], [22, 0], [22, 18], [0, 18]];
  d.rules = WaffleRules.create();
  const defs = new Map([["pin", {id: "pin", footprint: {shapes: [], pads: [{number: "1", x: 0, y: 0, w: .5, h: .5, drill: .2, shape: "round", angle: 0}]}}]]);
  const pins = [[3,14],[17.5,13],[3.5,11],[19,7.5],[2,4],[18.5,13],[4,11.5],[18.5,15],[2.5,6],[16,6.5]];
  for (const [i, [x, y]] of pins.entries()) d.items.push({id: "p" + i, kind: "part", ref: "J" + i, def: "pin", x, y, angle: 0, layer: "Top", pinNets: {1: "N" + Math.floor(i / 2)}});
  const walls = [[[10,3.5],[9,13]],[[9,5.5],[11,15.5]],[[11.5,8],[7.5,13]],[[8.5,3],[8,12.5]],[[8,6],[10.5,10]],[[9,6.5],[8.5,13]]];
  for (const [i, points] of walls.entries()) d.items.push({id: "wall" + i, kind: "track", net: "BLOCK", width: .4, layer: i % 3 ? "Top" : "Bottom", locked: true, points});
  const before = JSON.stringify(d.items);
  // (Via minimisation may take a share of the time routing took: a pause of the machine must not end it here.)
  const plan = V2.routeBoard(d, defs, {layers: ["Top", "Bottom"], router: {viaCost: 4, viaMinimizeBudget: Infinity}, fanout: false, tune: false});
  assert.equal(before, JSON.stringify(d.items), "preview preserves original copper");
  assert.equal(plan.report.routed, 7);
  assert.equal(plan.report.vias, 2);
  assert.ok(plan.report.length < 91, "previous single path used 95.599 mm");
  assert.ok(plan.report.directConnections.shorterMm > 5.5);
  const result = applyCheck(d, defs, plan);
  assert.equal(result.airwires, 0);
  assert.equal(result.shorts, 0);
  assert.deepEqual(result.violations, []);
  assert.deepEqual(WaffleRules.drc(d, defs, d.rules, {types: ["clearance"]}).violations, []);
});

test("locked copper and fixed nets are never touched", () => {
  const {p, b, defs} = sample();
  const locked = b.items.find(i => i.kind === "track" && i.net === "VIN");
  locked.locked = true;
  const fixedNet = b.items.find(i => i.kind === "track" && i.net && i.net !== "VIN")?.net;
  const plan = V2.routeBoard(b, defs, {project: p, lockPreroutes: false, fixedNets: [fixedNet]});
  assert.ok(!plan.remove.includes(locked.id));
  assert.ok(!plan.remove.some(id => b.items.find(i => i.id === id)?.net === fixedNet), "fixed net copper is not ripped up");
  assert.ok(!plan.add.some(i => i.net === fixedNet), "fixed net is not routed");
  const r = applyCheck(b, defs, plan, p);
  assert.ok(b.items.includes(locked));
  assert.deepEqual(r.violations, []); assert.equal(r.shorts, 0);
});
// The post-routing checker reads the keep-out restrictions the router does (Waffle.keepoutBlocks): under a
// via-only keep-out the tracks gloss and shorten as on a bare board, and none of the copper is in a keep-out
// (WafflePCBDraw.keepoutViolations).
test("post-processing honours keep-out restrictions", () => {
  for (const m of ["spatial", "pcb-appearance", "pcb-draw"]) require(require("../support/app-source-paths.cjs").appFile(m + ".js"));
  const run = restrictions => {
    const {p, b, defs} = sample();
    b.items = b.items.filter(i => !(i.kind === "track" || i.kind === "via"));
    const [x0, y0, x1, y1] = A.bounds(b.outline);
    if (restrictions !== undefined) b.items.push({id: "ko", kind: "graphic", layer: "Keepout", width: 0, closed: true, fill: true, points: [[x0, y0], [x1, y0], [x1, y1], [x0, y1]], keepoutRestrictions: restrictions});
    const plan = V2.routeBoard(b, defs, {project: p, router: {vias: false}}), before = new Set(b.items.map(i => i.id));
    V2.applyPlan(b, plan);
    assert.deepEqual(WafflePCBDraw.keepoutViolations(b, defs, {limit: Infinity}).filter(v => !before.has(v.id)), []);
    return plan.report;
  };
  const bare = run(), vias = run(A.keepoutBits.via);
  assert.ok(bare.gloss.changed > 0 && bare.directConnections.changed > 0, "the bare board is glossed and shortened");
  assert.deepEqual([vias.routed, vias.gloss, vias.directConnections], [bare.routed, bare.gloss, bare.directConnections], "a via-only keep-out stops no track change");
});
test("vias keep the hole-to-hole clearance (v1 and v2)", () => {
  for (const engine of ["v1", "v2"]) {
    const {d, defs} = H.routingBoard({seed: 2, ics: 6, passives: 50});
    const before = new Set(d.items.map(i => i.id));
    const opts = {layers: ["Top", "Inner 1", "Inner 2", "Bottom"]};
    const plan = engine === "v1" ? AR.routeBoard(d, defs, opts) : V2.routeBoard(d, defs, opts);
    V2.applyPlan(d, plan);
    const fresh = new Set(d.items.filter(i => !before.has(i.id)).map(i => i.id));
    const gap = WaffleRules.query(d, "holeToHole", {})?.gap ?? 0.254;
    assert.deepEqual(holeViolations(d, defs, fresh, gap), [], engine);
    assert.deepEqual(H.clearanceViolations(d, defs, fresh), [], engine);
  }
});
test("v2 uses fewer vias than v1 on a dense QFN board, with the same completion", () => {
  const r1 = (() => { const b = B.synthetic.qfn48(); const plan = AR.routeBoard(b.d, b.defs, {layers: b.layers}); return {plan, ...applyCheck(b.d, b.defs, plan)}; })();
  const r2 = (() => { const b = B.synthetic.qfn48(); const plan = V2.routeBoard(b.d, b.defs, {layers: b.layers}); return {plan, ...applyCheck(b.d, b.defs, plan)}; })();
  console.log("    QFN-48: v1 " + r1.plan.report.routed + "/" + r1.plan.report.total + " vias " + r1.plan.report.vias + " · v2 " + r2.plan.report.routed + "/" + r2.plan.report.total + " vias " + r2.plan.report.vias);
  assert.ok(r2.plan.report.routed >= r1.plan.report.routed);
  assert.ok(r2.plan.report.vias < r1.plan.report.vias);
  assert.deepEqual(r2.violations, []); assert.ok(r2.shorts <= 0);
});
test("connection shortening budgets each walkaround on the router's work clock", () => {
  const R = globalThis.WaffleRouter, walk = R.core.walkaround, budgets = [];
  R.core.walkaround = (ctx, ...args) => { budgets.push(ctx.until - R.core.clock()); return walk(ctx, ...args); };
  try {
    const b = B.synthetic.qfn48();
    V2.routeBoard(b.d, b.defs, {layers: b.layers});
  } finally { R.core.walkaround = walk; }
  assert.ok(budgets.length > 0, "the QFN board shortens connections round copper");
  for (const ms of budgets) assert.ok(Math.abs(ms - 4) < 1e-9, "walk budget " + ms + " ms of work");
});

test("differential pairs stay coupled and clean under v2", () => {
  const {d, defs} = H.pairBoard();
  const plan = V2.routeBoard(d, defs, {});
  assert.equal(plan.report.routed, plan.report.total);
  for (const pr of plan.report.pairs) assert.ok(pr.coupled > 0.7, pr.positive + " " + pr.coupled);
  const r = applyCheck(d, defs, plan);
  assert.deepEqual(r.violations, []);
  const drc = WaffleRules.drc(d, defs, d.rules, {}).violations.filter(v => v.type === "diffPairsRouting" || v.type === "clearance");
  assert.deepEqual(drc.map(v => v.type + " " + v.title), []);
});
test("matched-length groups are tuned after routing", () => {
  if (!globalThis.WaffleLength) return;
  const b = B.synthetic.membus();
  const plan = V2.routeBoard(b.d, b.defs, {layers: b.layers, lengthGroups: b.groups});
  assert.ok(plan.report.tuning && plan.report.tuning.nets > 0, JSON.stringify(plan.report.tuning));
  const r = applyCheck(b.d, b.defs, plan);
  assert.deepEqual(r.violations, []); assert.equal(r.shorts, 0);
  const dq = WaffleLength.evaluate(b.d, b.defs).find(g => g.key === "group:DQ");
  assert.ok(dq.spread <= 1, "DQ spread " + dq.spread);
});
test("autorouter v2 forwards options.project to WaffleLength.groups in prioritise and postProcess", () => {
  if (!globalThis.WaffleLength) return;
  const {appFile} = require("../support/app-source-paths.cjs");
  for (const m of ["net-intent", "signals", "project-rules"]) { try { require(appFile(m + ".js")); } catch {} }
  const d = A.sheet("pcb", "F2TuneV2");
  d.id = "f2-v2-board";
  d.outline = [[0, 0], [35, 0], [35, 25], [0, 25]];
  const pinDef = {id: "pin1", name: "Pin1", footprint: {shapes: [], pads: [{number: "1", x: 0, y: 0, w: .8, h: .8, shape: "rect", layer: "Top"}]}};
  d.items = [
    {id: "p1", kind: "part", ref: "U1", def: "pin1", x: 3, y: 6, angle: 0, layer: "Top", pinNets: {"1": "BUS0"}},
    {id: "p2", kind: "part", ref: "U2", def: "pin1", x: 18, y: 6, angle: 0, layer: "Top", pinNets: {"1": "BUS0"}},
    {id: "p3", kind: "part", ref: "U3", def: "pin1", x: 3, y: 18, angle: 0, layer: "Top", pinNets: {"1": "BUS1"}},
    {id: "p4", kind: "part", ref: "U4", def: "pin1", x: 28, y: 18, angle: 0, layer: "Top", pinNets: {"1": "BUS1"}}
  ];
  delete d.rules;
  const rawProj = {format: "atrium", version: 1, id: "f2-v2-proj", name: "F2V2", documents: [d], library: [pinDef]};
  WaffleRules.store(d, rawProj, {
    version: 2, units: "mm",
    netClasses: {DDR: ["BUS0", "BUS1"]},
    list: [
      {id: "clr", type: "clearance", name: "Clr", enabled: true, priority: 1, gap: .2, scope: {kind: "all"}, scope2: {kind: "all"}},
      {id: "w", type: "width", name: "W", enabled: true, priority: 1, min: .15, preferred: .2, max: 1, scope: {kind: "all"}},
      {id: "ml", type: "matchedLengths", name: "DDRMatch", enabled: true, priority: 1, tolerance: .25, scope: {kind: "netclass", value: "DDR"}}
    ]
  });
  const project = JSON.parse(JSON.stringify(rawProj)), board = project.documents[0], defs = new Map(project.library.map(x => [x.id, x]));
  const seenProjects = [];
  const origGroups = WaffleLength.groups;
  const origL = globalThis.WaffleLength;
  globalThis.WaffleLength = {...origL, groups: (docArg, defsArg, optsArg) => { seenProjects.push(optsArg?.project); return origGroups(docArg, defsArg, optsArg); }};
  try {
    const plan = V2.routeBoard(board, defs, {project, layers: ["Top", "Bottom"], fanout: false});
    assert.ok(seenProjects.length >= 2, "WaffleLength.groups called in both prioritise and postProcess");
    assert.ok(seenProjects.every(p => p === project), "every WaffleLength.groups call receives options.project");
    assert.ok(plan.report.tuning && plan.report.tuning.groups >= 1, "Format-2 matchedLengths rule discovered and tuned in postProcess: " + JSON.stringify(plan.report.tuning));
  } finally {
    globalThis.WaffleLength = origL;
  }
});
test("routing core reports landed routes for live drawing", () => {
  const {p, b, defs} = sample();
  b.items = b.items.filter(i => i.kind !== "track" && i.kind !== "via");
  const prep = AR.prepare(b, defs, {project: p, router: {live: true}});
  const it = AR.core.route(prep.job);
  let landed = 0;
  for (let s = it.next(); !s.done; s = it.next()) for (const d of s.value.landed || []) { assert.ok(Array.isArray(d.segs) && Array.isArray(d.vias)); landed++; }
  assert.ok(landed > 0);
  // The worker merges deltas of progress events it does not post.
  const posted = [], scope = {postMessage: m => posted.push(m)};
  AR.WaffleRouteServe(scope, AR.core);
  scope.onmessage({data: {type: "solve", id: 1, job: AR.prepare(b, defs, {project: p, router: {live: true}}).job}});
  assert.equal(posted.at(-1).type, "result");
});

// ------------------------------------------------------------------ fanout v2
test("fanout v2: BGA ring-by-ring escape layers, plane vias, preferred layers", () => {
  const b = B.synthetic["bga256-6L"]();
  const u = b.d.items.find(i => i.ref === "U1");
  const f = F.planV2(b.d, b.defs, {components: [u.id], layers: b.layers});
  const comp = f.report.components[0];
  assert.equal(comp.kind, "bga");
  assert.deepEqual(comp.escape.rings.slice(0, 3).map(r => r.layer), ["Top", "Top", "Inner 1"]);
  assert.ok(f.report.powerVias > 0, "power balls get plane vias");
  assert.ok(Object.values(f.report.prefLayers).includes("Inner 1"));
  assert.equal(f.report.microvias, 0, "no microvias without an HDI build-up");
  const r = applyCheck(b.d, b.defs, f);
  assert.deepEqual(r.violations, []); assert.equal(r.shorts, 0);
});
test("fanout v2 on an HDI board: via-in-pad microvias, stacked within the limit, else staggered", () => {
  for (const stacking of [undefined, "staggered"]) {
    const b = B.synthetic["bga256-6L"]();
    b.d.items.push({id: "in4", kind: "track", layer: "Inner 4", width: 0.1, points: [[1, 1], [1.5, 1]], net: ""});
    b.d.hdi = {version: 1, top: 2, bottom: 2, ...(stacking ? {stacking} : {}), microvia: {diameter: 0.25, drill: 0.1}};
    const u = b.d.items.find(i => i.ref === "U1");
    const project = {documents:[b.d],library:[...b.defs.values()]};
    const options = {components:[u.id],layers:["Top","Inner 2","Inner 3","Bottom"],project};
    assert.equal(F.planV2(b.d,b.defs,options).report.microvias,0, "the original broad rules exclude the specified laser drill");
    WaffleHDI.addRules(b.d,project,b.defs);
    const f = F.planV2(b.d, b.defs, options);
    const sized = WaffleRules.drc({...b.d,items:[...b.d.items,...f.add]},b.defs,WaffleRules.stored(b.d,project),{project,types:["viaStyle","annularRing","holeSize","holeToHole"]});
    const added = new Set(f.add.map(i=>i.id));
    assert.deepEqual(sized.violations.filter(v=>added.has(v.id)),[]);
    const rep = f.report;
    assert.ok(rep.microvias > 0 && rep.viaInPad > 0, JSON.stringify({m: rep.microvias, v: rep.viaInPad}));
    if (stacking) assert.ok(rep.staggered > 0 && !rep.stacks); else assert.ok(rep.stacks > 0 && !rep.staggered);
    const micro = f.add.filter(i => i.microvia);
    assert.ok(micro.every(v => v.fromLayer && v.toLayer && v.diameter === 0.25 && v.drill === 0.1));
    const r = applyCheck(b.d, b.defs, f);
    assert.deepEqual(r.violations, []); assert.equal(r.shorts, 0);
  }
});
test("fanout v2: differential pair balls get mirrored dog-bones", () => {
  const b = B.synthetic["bga256-4L"]();
  const u = b.d.items.find(i => i.ref === "U1"), def = b.defs.get(u.def);
  // Two adjacent ring-3 balls in one row become a pair.
  const pads = F.partPads(u, def), ring3 = pads.filter(p => /^S/.test(p.net) && Math.abs(p.ly + 0.8 * 3.5) < 0.01).sort((a, c) => a.lx - c.lx);
  const k = ring3.findIndex((q, i) => i + 1 < ring3.length && q.lx > -4.5 && q.lx < -1 && Math.abs(ring3[i + 1].lx - q.lx - 0.8) < 0.01);
  assert.ok(k >= 0, "two adjacent signal balls");
  const [a, c] = [ring3[k], ring3[k + 1]];
  b.d.rules.diffPairs = [{name: "DP", positive: a.net, negative: c.net}];
  const f = F.planV2(b.d, b.defs, {components: [u.id], layers: b.layers});
  const via = n => f.add.find(i => i.kind === "via" && i.net === n);
  const va = via(a.net), vc = via(c.net);
  assert.ok(va && vc);
  // Mirror image about the vertical axis between the two balls.
  const mid = (a.at[0] + c.at[0]) / 2;
  assert.ok(Math.abs((va.x - mid) + (vc.x - mid)) < 1e-6 && Math.abs(va.y - vc.y) < 1e-6, JSON.stringify([va.x, va.y, vc.x, vc.y, mid]));
});
test("fanout v2 thermal vias in a QFN exposed pad", () => {
  const b = B.synthetic.qfn48();
  b.d.items.push({id: "in1", kind: "track", layer: "Inner 1", width: 0.1, points: [[1, 1], [1.5, 1]], net: ""});
  const u = b.d.items.find(i => i.ref === "U1");
  const f = F.planV2(b.d, b.defs, {components: [u.id]});
  assert.ok(f.report.thermal > 0, "exposed GND pad gets a thermal via array");
  const r = applyCheck(b.d, b.defs, f);
  assert.deepEqual(r.violations, []); assert.equal(r.shorts, 0);
});
test("holeToHole.allowStackedMicrovias === false forces staggered fanout and blocks stacked hdiVias in autorouter v2", () => {
  const b = B.synthetic["bga256-6L"]();
  b.d.items.push({id: "in4", kind: "track", layer: "Inner 4", width: 0.1, points: [[1, 1], [1.5, 1]], net: ""});
  const st6 = WaffleStackup.preset("6");
  let dk6 = 0;
  for (const l of st6.layers) if (l.type === "Dielectric") { dk6++; if (dk6 <= 2 || dk6 >= 4) { l.thickness = .075; l.dielectric = "Prepreg"; } }
  b.d.stackup = {version: 1, layers: st6.layers, drillPairs: []};
  b.d.hdi = {version: 1, top: 2, bottom: 2, microvia: {diameter: 0.25, drill: 0.1}};
  const u = b.d.items.find(i => i.ref === "U1");
  const project = {documents: [b.d], library: [...b.defs.values()]};
  WaffleHDI.addRules(b.d, project, b.defs);
  const set = WaffleRules.stored(b.d, project);
  const hh = set.list.find(r => r.type === "holeToHole");
  if (hh) hh.allowStackedMicrovias = false;
  else set.list.push({id: "hh_nostack", type: "holeToHole", enabled: true, scope: WaffleDesignQueryRecord.selector("all"), gap: 0.254, allowStackedMicrovias: false});
  WaffleRules.store(b.d, project, set);

  const f = F.planV2(b.d, b.defs, {components: [u.id], layers: ["Top", "Inner 2", "Inner 3", "Bottom"], project});
  assert.ok(f.report.microvias > 0 && f.report.staggered > 0 && !f.report.stacks, "allowStackedMicrovias:false staggers instead of stacking");
  const afterFan = {...b.d, items: [...b.d.items, ...f.add]};
  const fanDrc = WaffleRules.drc(afterFan, b.defs, WaffleRules.stored(b.d, project), {project, types: ["holeToHole", "hdiVias", "clearance"]});
  const added = new Set(f.add.map(i => i.id));
  assert.deepEqual(fanDrc.violations.filter(v => added.has(v.id) || added.has(v.otherId)), [], JSON.stringify(fanDrc.violations));
  const microIds = new Set(f.add.filter(i => i.microvia).map(i => i.id));
  const microDrc = WaffleRules.drc(afterFan, b.defs, WaffleRules.stored(b.d, project), {project, types: ["viaStyle", "annularRing", "holeSize"]});
  assert.deepEqual(microDrc.violations.filter(v => microIds.has(v.id)), [], JSON.stringify(microDrc.violations));

  // Autorouter v2 hdiVias post-pass must not stack microvias when allowStackedMicrovias === false.
  const pb = Waffle.project("AR2HDI", WaffleParts.catalogue), db = pb.documents.find(d => d.kind === "pcb");
  db.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
  const st = WaffleStackup.preset("8");
  let dk = 0;
  for (const l of st.layers) if (l.type === "Dielectric") { dk++; if (dk <= 2 || dk >= 6) { l.thickness = .075; l.dielectric = "Prepreg"; } }
  db.stackup = {version: 1, layers: st.layers, drillPairs: []};
  WaffleHDI.apply(db, new Map(), {config: {top: 2, bottom: 2, microvia: {diameter: 0.25, drill: 0.1, ipc4761: "VII"}}}, pb);
  const s2 = WaffleRules.stored(db, pb);
  const hh2 = s2.list.find(r => r.type === "holeToHole");
  if (hh2) hh2.allowStackedMicrovias = false;
  else s2.list.push({id: "hh2", type: "holeToHole", enabled: true, scope: WaffleDesignQueryRecord.selector("all"), gap: 0.254, allowStackedMicrovias: false});
  WaffleRules.store(db, pb, s2);
  db.items.push(
    {id: "a1", kind: "pad", x: 5, y: 10, w: .5, h: .5, shape: "round", layer: "Top", net: "SIG"},
    {id: "a2", kind: "pad", x: 20, y: 10, w: .5, h: .5, shape: "round", layer: "Inner 2", net: "SIG"},
    {id: "w1", kind: "track", points: [[12, 1], [12, 19]], width: .3, layer: "Top", net: "GND"}
  );
  const plan = V2.routeBoard(db, new Map(), {project: pb, layers: ["Top", "Inner 2"], fanout: false, viaDiameter: 0.6, viaDrill: 0.3});
  const arVias = plan.add.filter(i => i.kind === "via");
  assert.ok(arVias.length > 0 && arVias.every(v => !v.microvia), "allowStackedMicrovias:false keeps through via rather than stacking microvias");
  const afterAr = {...db, items: [...db.items, ...plan.add]};
  const arDrc = WaffleRules.drc(afterAr, new Map(), WaffleRules.stored(db, pb), {project: pb, types: ["holeToHole", "hdiVias"]});
  assert.deepEqual(arDrc.violations, [], JSON.stringify(arDrc.violations));
});
// The canvas preview draws each layer in the colour the PCB editor gives it (WafflePCBAppearance.color).
test("the preview draws routes in the layers' colours", () => {
  require(require("../support/app-source-paths.cjs").appFile("pcb-appearance.js"));
  const {b} = sample(), hadDocument = "document" in globalThis, oldHost = globalThis.WaffleNavHost;
  let renderer = null;
  globalThis.WaffleNavHost = {addRenderer: f => { renderer = f; return () => { renderer = null; }; }, redraw() {}};
  if (!hadDocument) globalThis.document = {};
  try {
    V2.preview.show(b, {add: [{kind: "track", net: "N1", layer: "Top", width: .2, points: [[0, 0], [1, 0]]},
      {kind: "track", net: "N2", layer: "Inner 1", width: .2, points: [[0, 1], [1, 1]]}]});
    const strokes = [], ctx = {save() {}, restore() {}, beginPath() {}, moveTo() {}, lineTo() {}, arc() {}, fill() {},
      stroke() { strokes.push(this.strokeStyle); }};
    renderer(b).overlay(ctx, {scale: 1});
    assert.deepEqual(strokes, [WafflePCBAppearance.color("Top"), WafflePCBAppearance.color("Inner 1")]);
  } finally {
    V2.preview.clear();
    globalThis.WaffleNavHost = oldHost;
    if (!hadDocument) delete globalThis.document;
  }
});

// ------------------------------------------------------------------ the page's run (start), route by route
// go(b, {route(n, job, on) -> result, options, cancelAt}): start() with routes that this suite gives; the clock stands still
// unless route() moves it. -> {seen: [phase or "again"], jobs, error, plan, stopped}
async function go({d, defs, project}, {route, options = {}}) {
  const seen = [], jobs = [], out = {seen, jobs, stopped: 0, clock: 0}, real = performance.now;
  performance.now = () => out.clock;
  AR.use((job, on) => {
    jobs.push(job.options);
    return {promise: Promise.resolve().then(() => route(jobs.length, job, on, out)), cancel() { out.stopped++; }};
  });
  try {
    out.run = V2.start(d, defs, {project, ...options}, {onProgress: e => { if (seen.at(-1) !== e.phase) seen.push(e.phase); }, onRestart: () => seen.push("again")});
    out.plan = await out.run.promise;
  } catch (error) { out.error = error; }
  finally { performance.now = real; AR.use(null); }
  return out;
}
const bare = () => { const {p, b, defs} = sample(); b.items = b.items.filter(i => i.kind !== "track" && i.kind !== "via"); return {d: b, defs, project: p}; };
// A route that leaves one connection open, so that the retries are due.
const open = job => { const r = AR.core.runSync(job); r.stats.routed = r.stats.total - 1; return r; };
const NAMES = ["finer grid", "global routing guides", "finer grid, cheap vias"], RETRIES = NAMES.map(n => "Retry (" + n + ")");
test("a first route that is lost late starts afresh: the same retries with the same time, and its fanout is told again", async () => {
  const once = await go(bare(), {route: (n, job) => open(job), options: {router: {timeLimit: 5000}}});
  assert.equal(once.error, undefined); assert.deepEqual(once.seen, [...RETRIES, "Post-processing"]); assert.deepEqual(once.jobs.map(o => o.timeLimit), [5000, 5000, 5000, 5000]);
  const lost = await go(bare(), {options: {router: {timeLimit: 5000}}, route: (n, job, on, out) => { if (n === 1) { out.clock += 4200; on.onRestart(); } return open(job); }});
  assert.equal(lost.error, undefined); assert.deepEqual(lost.seen, ["again", ...once.seen]); assert.deepEqual(lost.jobs, once.jobs);
  // Time that a route took itself counts, as ever.
  const slow = await go(bare(), {options: {router: {timeLimit: 5000}}, route: (n, job, on, out) => { out.clock += 1500; return open(job); }});
  assert.deepEqual(slow.jobs.map(o => o.timeLimit), [5000, 3500, 2000]);
  const g = B.synthetic["bga256-6L"](), fan = await go({d: g.d, defs: g.defs}, {options: {layers: g.layers}, route(n, job, on) { on.onRestart(); throw Error("enough"); }});
  assert.equal(fan.error.message, "enough"); assert.deepEqual(fan.seen, ["Fanout", "again", "Fanout"]);
});
test("a retry that is lost once is told again and takes no time from the others; one that fails leaves the best route", async () => {
  const main = {phase: "Main routing"};
  const lost = await go(bare(), {options: {router: {timeLimit: 5000}}, route(n, job, on, out) { if (n === 2) { on.onProgress(main); out.clock += 4200; on.onRestart(); } return open(job); }});
  assert.equal(lost.error, undefined); assert.deepEqual(lost.seen, [RETRIES[0], "Main routing", ...RETRIES, "Post-processing"]); assert.deepEqual(lost.jobs.map(o => o.timeLimit), [5000, 5000, 5000, 5000]);
  const first = await go(bare(), {options: {alternates: false}, route: (n, job) => open(job)}), items = plan => plan.add.map(({id, ...i}) => i);
  const failing = await go(bare(), {route(n, job) { if (n > 1) throw Error("lost twice"); return open(job); }});
  assert.equal(failing.error, undefined); assert.deepEqual(items(failing.plan), items(first.plan)); assert.equal(failing.plan.report.alternate, undefined);
  assert.deepEqual(failing.seen, [...RETRIES.flatMap(r => [r, r + " failed"]), "Post-processing"]);
  // The next retry can still be better.
  const better = await go(bare(), {route(n, job) { if (n === 2) throw Error("lost twice"); return n === 1 ? open(job) : AR.core.runSync(job); }});
  assert.equal(better.plan.report.alternate, NAMES[1]); assert.equal(better.plan.report.routed, better.plan.report.total);
  // The first route has nothing to fall back on.
  assert.equal((await go(bare(), {route() { throw Error("lost twice"); }})).error.message, "lost twice");
});
test("the retry for pairs: told again after a loss, and its failure leaves the plan", async () => {
  const R = globalThis.WaffleRules, name = "Retry (pair-friendly via cost)";
  globalThis.WaffleRules = {...R, drc: (...args) => args[3]?.types?.[0] === "diffPairsRouting" ? {violations: [{}]} : R.drc(...args)};
  try {
    const lost = await go(H.pairBoard(), {route(n, job, on) { if (n === 2) on.onRestart(); return AR.core.runSync(job); }});
    assert.equal(lost.error, undefined); assert.equal(lost.jobs.length, 2); assert.deepEqual(lost.seen, ["Post-processing", name]);
    const failing = await go(H.pairBoard(), {route(n, job) { if (n === 2) throw Error("lost twice"); return AR.core.runSync(job); }});
    assert.equal(failing.error, undefined); assert.equal(failing.plan.report.routed, failing.plan.report.total); assert.equal(failing.plan.report.pairViolations, 1); assert.deepEqual(failing.seen, ["Post-processing", name + " failed"]);
  } finally { globalThis.WaffleRules = R; }
});
test("a cancel ends the route that runs, and discards the one that is finished", async () => {
  for (const at of [1, 2]) {
    const out = await go(bare(), {route(n, job, on, out) { if (n < at) return open(job); out.run.cancel(); throw Object.assign(Error("Cancelled."), {cancelled: true}); }});
    assert.ok(out.error?.cancelled, "route " + at); assert.equal(out.plan, undefined); assert.deepEqual([out.stopped, out.jobs.length], [1, at]);
    assert.ok(!out.seen.some(phase => phase.endsWith("failed")));
  }
});

require("../support/async-suite.cjs")(async () => {
  let failed = 0;
  for (const t of tests) {
    try { const s = now(); await t.fn(); console.log("ok   " + t.name + " (" + (now() - s).toFixed(0) + " ms)"); }
    catch (error) { failed++; console.log("FAIL " + t.name + "\n" + (error && error.stack || error)); }
  }
  console.log(tests.length - failed + "/" + tests.length + " autorouter v2 tests passed");
  if (failed) throw Error(failed + " autorouter v2 test" + (failed === 1 ? "" : "s") + " failed");
});
