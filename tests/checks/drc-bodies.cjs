"use strict";
// Component Clearance while a board is edited (drc-bodies.js), through the board worker's own requests (drc-worker.js): after
// each edit it finds what a full check finds, judges only what the edit could change, goes on without a 3D model that has not
// been read and says so, and keeps nothing for a board without the rule.
// Run: node tests/checks/drc-bodies.cjs
const assert = require("node:assert/strict");
const {appFile} = require("../support/app-source-paths.cjs");
for (const m of ["model", "parts", "pcb-appearance", "pcb-pours", "pcb-draw", "component-classes", "query", "rules", "stackup", "board-shape", "rigid-flex",
  "zip", "fab-outputs", "step-export", "flex-fold", "step-import", "collision-3d", "pcb-edit", "mcad", "mcad-step", "drc", "drc-fixes", "drc-online",
  "variants", "part-body", "part-models", "drc-bodies", "drc-worker"]) require(appFile(m + ".js"));
const A = Waffle, S = WaffleSTEP, C3 = WaffleCollision3D, R = WaffleRules, PM = WafflePartModels, RF = WaffleRigidFlex, ST = WaffleStackup;

const box = (w, h, z) => {
  const P = [[-w / 2, -h / 2], [w / 2, -h / 2], [w / 2, h / 2], [-w / 2, h / 2]], doc = {id: "s", kind: "pcb", name: "Box", grid: 1, outline: P, items: [], notes: []};
  const m = S.model({name: "Box", documents: [doc], library: []}, "s", {components: false});
  m.board.bodies = [{name: "Box", prism: {loops: [P.map((a, i) => ({a, b: P[(i + 1) % 4]}))], z0: 0, z1: z}}]; m.parts = []; m.layers = [];
  return S.step(m, {deterministic: true});
};
const TEXT = {small: box(3, 2, 1), tall: box(4, 4, 6)};
const model = (text, extra) => ({stepText: text, offset: [0, 0, 0], rotation: [0, 0, 0], ...extra});
const def = (id, model3d, drill) => ({id, name: id, prefix: "U", footprint: {name: id, pads: [{number: "1", x: 0, y: 0, w: .8, h: .8, ...(drill && {drill, shape: "round", layer: "Multi", plated: true})}],
  ...(model3d ? {model3d} : {height: 2, shapes: [{kind: "path", layer: "Mechanical 13", closed: true, points: [[-2, -1], [2, -1], [2, 1], [-2, 1]]}]})}});
const LIB = () => [def("small", model(TEXT.small)), def("tall", model(TEXT.tall)), def("plain"), def("pin", null, 1)];
const rule = (id, type, values) => ({...R.create().list[0], id, type, name: id, enabled: true, priority: 1, scope: {kind: "all"}, scope2: {kind: "all"}, ...values});
const CLEAR = rule("Bodies", "componentClearance", {gap: .3, vertical: .3}), HEIGHT = rule("Low", "componentHeight", {min: 0, max: 3});

// A board, and the worker of its page: requests as live-pour-worker.js makes them, against the journal of its mirror.
function page(items, rules, {library = LIB(), folded = false} = {}) {
  const doc = A.sheet("pcb", "Board"), sheet = A.sheet("schematic", "Sheet");
  doc.outline = [[0, 0], [100, 0], [100, 30], [0, 30]];
  if (folded) {
    const st = ST.preset(4); delete st.derived;
    st.substacks = [{id: "flex", name: "Flex", flex: true, layers: ST.flexLayers(["Top", "Bottom"], st.layers.filter(ST.isCopper))}];
    doc.stackup = JSON.parse(JSON.stringify(st));
    for (const x of [35, 70]) ST.splitRegion(doc, {a: [x, -1], b: [x, 31]});
    ST.assignStack(doc, RF.regions(doc).find(g => RF.geometry.inside([50, 15], g.points)).id, "flex");
    RF.addBend(doc, {a: [50, 0], b: [50, 30], angle: 90, radius: 2, name: "B1"});
  }
  doc.items.push(...items.map((it, k) => ({id: "p" + k, kind: "part", ref: "U" + k, value: "", angle: 0, layer: "Top", ...it})));
  const project = {name: "Bodies", documents: [doc, sheet], library}, defs = new Map(library.map(d => [d.id, d])), journal = WaffleDRCOnline.snapshots();
  R.store(doc, project, R.migrate({...R.create(), list: rules}));
  journal.record(doc, null, null, "0");
  let from = null, others = 0; // others: what the page's journal counts of the other documents' changes
  const ask = async (operation, stopped) => {
    const version = {...journal.documentVersions(doc), others: "0," + others};
    const reply = await WaffleDRCWorker.check(project, doc, defs, {operation, version, from, outer: "0", budget: 1e9, preferences: {}, shorts: false, unrouted: false}, {ids: new Set(), items: new Map(), reader: journal}, stopped);
    if (operation === "online") from = version.seq;
    return reply;
  };
  return {doc, project, defs, ask, journal,
    edit(change) { change(doc.items); journal.record(doc, null, null, "0"); },
    redraw(part) { sheet.items[0] = part; others++; },
    full: () => { const {violations, unassessed} = R.drc(doc, defs, R.stored(doc, project), {project, types: ["componentClearance"], checkMode: "online"}); return {violations, unassessed}; }};
}
const found = ({violations, unassessed}) => JSON.parse(JSON.stringify({violations, unassessed}));
// What the page does with what a check lacks (part-models.js send), without its reader's worker.
function bring({project, doc}, lacking) {
  const at = new Map(lacking.map(l => [l.at, l.key]));
  PM.learn([...PM.named(project, doc)].filter(n => at.has(n.at)).map(n => ({key: at.get(n.at), text: n.slot.stepText})), WaffleSTEPImport);
}
const cases = [];
const test = (name, run) => cases.push([name, run]);

for (const folded of [false, true]) test("random edits" + (folded ? " of a board that folds" : "") + " leave what a full check finds", async () => {
  let seed = folded ? 5 : 3;
  const rnd = () => (seed = (Math.imul(seed, 1103515245) + 12345 >>> 0) % 2147483648) / 2147483648, any = list => list[Math.floor(rnd() * list.length)], kinds = ["small", "tall", "plain", "pin"];
  const place = () => ({x: 4 + rnd() * 92, y: 4 + rnd() * 22}), items = Array.from({length: 36}, (_, k) => ({def: kinds[k % 4], ...place()}));
  const p = page(items, [CLEAR], {folded}), undo = [];
  assert.ok((await p.ask("online")).wantsBodies.clears);
  bring(p, (await p.ask("bodies")).lacking);
  let findings = 0;
  for (let k = 0; k < 40; k++) {
    if (k) p.edit(list => {
      if (undo.length && rnd() < .25) { const was = undo.pop(); list.splice(0, list.length, ...was); return; }
      undo.push(list.slice());
      const at = Math.floor(rnd() * list.length), it = list[at], near = any(list), q = rnd();
      if (q < .1) list.splice(at, 1);
      else list[at] = {...it, ...(q < .5 ? {x: near.x + rnd() * 4 - 2, y: near.y + rnd() * 4 - 2} : q < .7 ? {layer: it.layer === "Top" ? "Bottom" : "Top"} : q < .85 ? {angle: it.angle + 90} : q < .95 ? {def: any(kinds)} : {dnp: !it.dnp})};
    });
    const made = await p.ask("bodies");
    assert.deepEqual(found(made), found(p.full()), "after edit " + k);
    findings += made.violations.length;
  }
  assert.ok(findings > 40, "the edits bring parts together: " + findings);
});

test("of two bodies that are as near, the same one is told as by a full check", async () => {
  const body = (y, w) => ({type: "extruded", side: "Top", rings: [[[-w, y - w], [w, y - w], [w, y + w], [-w, y + w]]], minZ: 0, maxZ: 2});
  const part = (id, bodies3d) => ({id, name: id, prefix: "U", footprint: {name: id, pads: [{number: "1", x: 0, y: 0, w: .8, h: .8}], bodies3d}});
  // Beside each "one" stands a "two", whose upper and lower body are equally far from it.
  const library = [part("two", [body(-1, .4), body(1, .4)]), part("one", [body(0, .5)]), part("wide", [body(0, 6)])];
  const p = page([...Array.from({length: 120}, (_, k) => ({def: k % 2 ? "one" : "two", x: 4 + (k % 12) * 1.1, y: 2 + Math.floor(k / 12) * 2.9})), {def: "wide", x: 85, y: 15}], [CLEAR], {library});
  await p.ask("online");
  let told = 0;
  for (let k = 0; k < 6; k++) {
    if (k) p.edit(list => { const at = k * 14, to = list[k * 22 + 1]; list[at] = {...list[at], x: to.x, y: to.y + .4}; });
    const made = await p.ask("bodies");
    assert.deepEqual(found(made), found(p.full()), "after edit " + k);
    told += made.violations.length;
  }
  assert.ok(told > 500, "the bodies stand together: " + told);
});

test("an edit makes only the parts that it changed due", async () => {
  const p = page([...Array.from({length: 40}, (_, k) => ({def: "plain", x: 5 + (k % 10) * 4.2, y: 5 + Math.floor(k / 10) * 2.2})), {def: "pin", x: 90, y: 20}], [CLEAR]);
  const session = WaffleDRCBodies.session(), rules = R.stored(p.doc, p.project);
  const due = key => {
    const steps = session.steps(p.doc, p.defs, rules, {project: p.project, journal: p.journal, version: p.journal.documentVersions(p.doc), key});
    steps.next();
    const n = session.due();
    while (!steps.next().done);
    return n;
  };
  assert.equal(due("a"), 42, "every part, and the board's own bodies");
  assert.equal(due("a"), 0);
  p.edit(list => { list[17] = {...list[17], x: list[17].x + .1}; });
  assert.equal(due("a"), 1);
  p.edit(list => { list[40] = {...list[40], x: 80}; });
  assert.equal(due("a"), 1, "a drilled part too, on a flat board");
  p.edit(list => { list.push({id: "t", kind: "track", layer: "Top", net: "", width: .2, points: [[1, 1], [9, 1]]}); });
  assert.equal(due("a"), 0, "copper is none of its business");
  assert.equal(due("b"), 42, "a change outside the board's objects makes everything due");
});

test("a model that is not read yet is told, asked for, and judged once it is there", async () => {
  PM.forget({documents: [], library: []});
  const ref = {model: {sha256: "ab".repeat(32), byteLength: 9}, offset: [0, 0, 0], rotation: [0, 0, 0]}, library = [...LIB(), def("filed", ref)];
  const p = page([{def: "plain", x: 10, y: 10}, {def: "plain", x: 13, y: 10}, {def: "filed", x: 40, y: 10}, {def: "plain", x: 43, y: 10}], [CLEAR, HEIGHT], {library});
  const first = await p.ask("online");
  assert.ok(!first.violations.some(v => v.type === "componentHeight"));
  const before = await p.ask("bodies");
  assert.deepEqual(before.violations.map(v => v.id), ["p0"], "the parts that are known are judged at once");
  assert.equal(before.later, 1);
  assert.deepEqual(before.unassessed.map(u => u.ids), [["p2"]]);
  assert.deepEqual(before.lacking, [{key: ref.model.sha256 + "/9", at: "library/filed/1"}]);
  assert.equal(before.again, false);
  PM.learn([{key: before.lacking[0].key, shape: WaffleSTEPImport.shapeOf(TEXT.tall)}]);
  const after = await p.ask("bodies");
  assert.equal(after.violations.length, 2);
  assert.deepEqual([after.later, after.unassessed, after.lacking, after.again], [0, [], [], true]);
  const again = await p.ask("online");
  assert.deepEqual(again.violations.filter(v => v.type === "componentHeight").map(v => v.id), ["p2"], "its height is judged again");
  assert.equal((await p.ask("bodies")).again, false);
});

test("a model that cannot be read stays told", async () => {
  PM.forget({documents: [], library: []});
  const p = page([{def: "filed", x: 40, y: 10}, {def: "plain", x: 43, y: 10}], [CLEAR], {library: [...LIB(), def("filed", {model: {sha256: "cd".repeat(32), byteLength: 9}, offset: [0, 0, 0], rotation: [0, 0, 0]})]});
  await p.ask("online");
  const {lacking} = await p.ask("bodies");
  PM.learn([{key: lacking[0].key}], WaffleSTEPImport);
  const reply = await p.ask("bodies");
  assert.deepEqual([reply.later, reply.lacking, reply.unassessed.map(u => u.ids)], [0, [], [["p0"]]]);
});

test("a run that an edit stops is finished by the next one", async () => {
  const p = page(Array.from({length: 60}, (_, k) => ({def: "tall", x: 5 + (k % 15) * 4.1, y: 5 + Math.floor(k / 15) * 4.1})), [CLEAR]);
  bring(p, (await p.ask("online"), await p.ask("bodies")).lacking);
  let asked = 0;
  const now = performance.now;
  performance.now = () => asked += 20; // every step takes longer than a slice
  try { assert.deepEqual(await p.ask("bodies", () => true), {}); } finally { performance.now = now; }
  p.edit(list => { list[3] = {...list[3], x: list[3].x + .1}; });
  assert.deepEqual(found(await p.ask("bodies")), found(p.full()));
});

test("a part that a schematic says is not fitted is left out", async () => {
  const p = page([{def: "plain", x: 10, y: 10, link: "L1"}, {def: "plain", x: 13, y: 10}], [CLEAR]);
  const gate = {id: "s0", kind: "part", def: "plain", ref: "U0", link: "L1", x: 0, y: 0};
  p.redraw(gate);
  await p.ask("online");
  assert.equal((await p.ask("bodies")).violations.length, 1);
  p.redraw({...gate, dnp: true});
  assert.deepEqual(found(p.full()).violations, []);
  const reply = await p.ask("bodies");
  assert.deepEqual(found(reply), found(p.full()));
  assert.deepEqual(reply.unfit, [p.doc.items[0].id], "the page is told which parts were left out");
  p.redraw(gate);
  assert.equal((await p.ask("bodies")).violations.length, 1, "and is back once it is fitted");
});

test("the rule has an Online switch of its own", async () => {
  assert.ok(!R.BATCH_ONLY.has("componentClearance"), "the rule editor offers the switch");
  const p = page([{def: "plain", x: 10, y: 10}, {def: "plain", x: 13, y: 10}], [CLEAR]);
  p.doc.ruleCheckSelection = {online: ["componentClearance"]};
  assert.equal((await p.ask("online")).wantsBodies, null);
  assert.deepEqual(p.full().violations, [], "checkMode: online");
});

test("without the rule nothing is asked and nothing is kept", async () => {
  const p = page([{def: "tall", x: 10, y: 10}, {def: "tall", x: 14.1, y: 10}], [CLEAR]);
  await p.ask("online"); bring(p, (await p.ask("bodies")).lacking);
  assert.equal((await p.ask("bodies")).violations.length, 1);
  assert.ok(C3.letGo(Infinity) > 0);
  R.store(p.doc, p.project, R.migrate({...R.create(), list: [{...CLEAR, enabled: false}]}));
  p.edit(() => {});
  assert.equal((await p.ask("online")).wantsBodies, null);
  assert.equal(C3.letGo(Infinity), 0, "the trees are let go");
});

test("batch DRC reports wantsBodies and unfitted parts, and drops bodies without the rule", async () => {
  const p = page([{def: "tall", x: 10, y: 10, link: "L1"}, {def: "tall", x: 14.1, y: 10}, {def: "tall", x: 18.2, y: 10}], [CLEAR]);
  p.redraw({id: "s0", kind: "part", def: "tall", ref: "U0", link: "L1", x: 0, y: 0, dnp: true});
  const first = await p.ask("batch");
  assert.deepEqual(first.wantsBodies, {clears: true});
  assert.equal(first.unfit, p.doc.items[0].id);
  bring(p, (await p.ask("bodies")).lacking);
  await p.ask("bodies");
  assert.ok(C3.letGo(Infinity) > 0);
  R.store(p.doc, p.project, R.migrate({...R.create(), list: [{...CLEAR, enabled: false}]}));
  p.journal.record(p.doc, null, null, "1");
  assert.equal((await p.ask("batch")).wantsBodies, null);
  assert.equal(C3.letGo(Infinity), 0, "batch drops body trees when the rule is off");
  assert.equal((await p.ask("batch")).unfit, undefined);
  R.store(p.doc, p.project, R.migrate({...R.create(), list: [rule("Return", "returnPath", {})]}));
  p.journal.record(p.doc, null, null, "1");
  assert.equal((await p.ask("batch")).unfit, p.doc.items[0].id, "the return path rule reads which capacitors are fitted");
});

test("a linked KiCad model is asked for, checked, and re-evaluated when dropped after a folder change", async () => {
  PM.forget({documents: [], library: []});
  const link = "${KIPRJMOD}/parts/cap.step";
  const library = [...LIB(), def("linked", {file: link, offset: [0, 0, 0], rotation: [0, 0, 0]})];
  const p = page([{def: "linked", x: 10, y: 10}, {def: "plain", x: 14, y: 10}], [CLEAR], {library});
  await p.ask("online");
  const first = await p.ask("bodies");
  assert.deepEqual(first.lacking, [{key: link, at: "library/linked/1"}]);
  assert.equal(first.later, 1);
  // First folder has a small 3x2x1 box -> clear of plain at x=14 (gap 0.5 > 0.3).
  PM.learn([{key: link, stamp: "small/1", shape: WaffleSTEPImport.shapeOf(TEXT.small)}]);
  const clear = await p.ask("bodies");
  assert.deepEqual([clear.later, clear.lacking, clear.violations.length], [0, [], 0]);
  // Folder changes: links are dropped -> worker asks for the link again even though the part had no gap.
  assert.equal(PM.learn([{key: "${", drop: true}]), true);
  const dropped = await p.ask("bodies");
  assert.deepEqual(dropped.lacking, [{key: link, at: "library/linked/1"}]);
  assert.equal(dropped.later, 1);
  // New folder has a wider 4x4x6 box -> touches plain at x=14 (gap 0 < 0.3).
  PM.learn([{key: link, stamp: "tall/2", shape: WaffleSTEPImport.shapeOf(TEXT.tall)}]);
  const hit = await p.ask("bodies");
  assert.deepEqual([hit.later, hit.lacking, hit.violations.length], [0, [], 1]);
});

test("a check of the whole board never sends STEP files read before the folder of the models changed", async () => {
  for (const m of ["faults", "job-host", "finding-table", "live-pour-client"]) require(appFile(m + ".js"));
  const {doc, project, defs, journal} = page([{def: "plain", x: 14, y: 10}], [CLEAR]), key = "${KIPRJMOD}/parts/stale.step", posted = [];
  const worker = {terminate() {}, postMessage(message) {
    posted.push(message);
    if (message.type === "drc") queueMicrotask(() => worker.onmessage({data: {type: "result", id: message.id, result: {}}}));
  }};
  const client = WaffleLivePourClient.create(() => worker, value => value);
  let calls = 0;
  await client.check(doc, defs, project, journal, () => true, {operation: "batch", models: async () => {
    if (++calls > 1) return [{key, stamp: "new/2", bytes: new Uint8Array([4, 5, 6])}];
    client.dropLinks();
    return [{key, stamp: "old/1", bytes: new Uint8Array([1, 2, 3])}];
  }});
  client.close();
  assert.deepEqual(posted.filter(m => m.type === "models").flatMap(m => m.rows).map(r => r.drop ? r.key : r.stamp), ["${", "new/2"]);
  assert.ok(posted.findIndex(m => m.type === "models") < posted.findIndex(m => m.type === "drc"));
  assert.equal(calls, 2);
});

test("WaffleDRCBodiesLive.findings(d) returns null for an unseeded board so seededBodies are not masked", async () => {
  const prevI18n = globalThis.WaffleI18n;
  globalThis.WaffleI18n ||= {define: dict => key => dict[key] || key};
  try {
    require(appFile("drc-bodies-live.js"));
    const board = A.sheet("pcb", "Unseeded"), seeded = [{type: "componentClearance", id: "p1", otherId: "p2"}], EMPTY = Object.freeze([]);
    assert.equal(WaffleDRCBodiesLive.findings(board), null, "unseeded board returns null, not a truthy empty array");
    assert.equal(WaffleDRCBodiesLive.findings(board) ?? seeded ?? EMPTY, seeded, "nullish fallback preserves state.seededBodies");
    WaffleDRCBodiesLive.seed(board, seeded);
    assert.equal(WaffleDRCBodiesLive.findings(board), seeded, "seeded board returns seeded findings");
    WaffleDRCBodiesLive.seed(board, []);
    assert.deepEqual(WaffleDRCBodiesLive.findings(board), [], "explicit empty findings override seededBodies");
    assert.notEqual(WaffleDRCBodiesLive.findings(board), null);
    WaffleDRCBodiesLive.clear(board);
    assert.equal(WaffleDRCBodiesLive.findings(board), null, "cleared board returns null again");
  } finally {
    if (prevI18n === undefined) delete globalThis.WaffleI18n; else globalThis.WaffleI18n = prevI18n;
  }
});
require("../support/async-suite.cjs")(async () => {
  for (const [name, run] of cases) { await run(); console.log("ok - " + name); }
});
