"use strict";
// Sync status (sync-status.js): library/schematic/PCB edits, undo/redo, deferred recording,
// lazy loading races, positional links, Efficiency occlusion/timers, refill overlap, and board sync scopes.
const assert = require("node:assert/strict"), {loadApp, withGlobals, defsOf} = require("../support/project-test.cjs");
loadApp("model", "hierarchy", "undo-store", "project-session", "power", "component-families", "eco", "sync-status"); const page = require("../support/follow.cjs").page();
const A = Waffle, U = WaffleUndoStore, J = WaffleJournal, S = WaffleSyncStatus, E = WaffleECO, hierarchy = WaffleHierarchy;
const sym = (id, x) => ({id, name: id, prefix: "U", symbol: {pins: [{number: "1", name: "Pin", x, y: 0}], shapes: []},
  footprint: {name: id, pads: [{number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect"}], shapes: []}});
const project = A.project("Shared symbol", [sym("shared", 2), sym("other", 2)]);
const [sheet, board] = project.documents, untouched = A.sheet("schematic", "Untouched"); project.documents.push(untouched);
const defs = defsOf(project), shared = defs.get("shared"); shared.symbol.parts = 2; shared.symbol.pins[0].part = 1;
const placed = {...A.instantiate(project, shared, [0, 0]), id: "gate", ref: "U1"}; sheet.items.push(placed);
for (const [x, label] of [[2, "SIGNAL"], [9, "ALTERNATE"]])
  sheet.items.push({id: "wire-" + x, kind: "wire", points: [[x, 0], [x, 5]]}, {id: "label-" + x, kind: "netlabel", x, y: 5, text: label});
const unrelated = {...A.instantiate(project, defs.get("other"), [0, 0]), id: "unrelated", ref: "U2"}; untouched.items.push(unrelated);
board.items.push({...A.instantiate(project, shared, [10, 10], 0, placed), id: "board-gate", pinNets: {"1": "SIGNAL"}},
  {...A.instantiate(project, defs.get("other"), [15, 15], 0, unrelated), id: "board-unrelated"},
  {id: "route", kind: "track", layer: "Top", net: "SIGNAL", width: .2, points: [[10, 10], [10, 11]]});
let revision = 0, refills = 0, plans = 0, activeProject = project, activeBoard = board, activeDefs = defs;
const graphReads = [], history = [], future = [], hostListeners = new Map(), options = {board: board.id, direction: "pcb"};
globalThis.WaffleHierarchy = {...hierarchy, local(d, ds) { graphReads.push(d.id); return hierarchy.local(d, ds); }};
globalThis.WaffleECO = {...E, planAsync(p, o, cur) { plans++; return E.planAsync(p, o, cur); }};
const fullPlan = () => E.plan(A.clone(project), options).changes.filter(c => c.selected || c.conflict);
const readConnect = () => hierarchy.compile(A.clone(project)).byDoc.get(sheet.id).byPin.get("gate/1");
const edit = (fn, commit = true) => { const b = U.mark(project, {current: board.id}); fn(); U.checkpoint(history, future, b); revision++; if (commit) J.record(project); else J.touch(project); };
const moveHistory = n => { assert.ok(U.jump(history, future, U.mark(project, {current: board.id}), n)); revision++; };
function assertStatus(p, d, s) {
  const plan = E.plan(A.clone(p), {...options, board: d.id, layout: false}), reviews = plan.review?.pending || 0, changes = plan.changes.filter(c => c.selected || c.conflict);
  assert.deepEqual({board: s.board, name: s.boardName, count: s.count, reviews: s.reviews, forward: s.forward, reverse: s.reverse,
    conflicts: s.conflicts, ignored: s.ignored, extras: s.extras, checked: s.checked}, {
    board: d.id, name: d.name, count: changes.length + reviews, reviews,
    forward: changes.filter(c => c.use !== "reverse" && !c.conflict).length, reverse: changes.filter(c => c.use === "reverse").length,
    conflicts: changes.filter(c => c.conflict).length, ignored: plan.changes.filter(c => c.ignored).length,
    extras: plan.issues.filter(i => /has no schematic component/.test(i)).length, checked: true});
}
U.mark(project, {current: board.id});
withGlobals({setTimeout: () => 0, document: {querySelector: () => null}}, () => {
  S.install({project: () => activeProject, doc: () => activeBoard, defs: () => activeDefs, revision: () => revision,
    authoredRevision: () => revision - refills, on: (e, fn) => hostListeners.set(e, fn), onEdit: fn => hostListeners.set("edit", fn), addRenderer() {}});
});
require("../support/async-suite.cjs")(async () => {
  assert.deepEqual([readConnect(), (await S.refresh()).count, fullPlan().length], ["SIGNAL", 0, 0]);
  graphReads.length = 0; const ver0 = J.libraryVersion(); edit(() => { shared.symbol.pins[0].x = 9; });
  assert.ok(defs.get("shared") === shared && J.libraryVersion() > ver0 && readConnect() === "ALTERNATE");
  const expected = fullPlan(); assert.ok(expected.some(c => c.action === "padNet" && c.after === "ALTERNATE"));
  assert.deepEqual([(await S.refresh()).count, graphReads], [expected.length, [sheet.id]]);
  for (const [dir, net] of [[-1, "SIGNAL"], [1, "ALTERNATE"]]) { moveHistory(dir); assert.deepEqual([readConnect(), (await S.refresh()).count], [net, fullPlan().length]); }
  graphReads.length = 0; const checked = plans; edit(() => { board.items.find(i => i.id === "route").points[1][1] += 1; }); await S.refresh();
  edit(() => WaffleComponentFamilies.create(project, "Family", [{defId: "shared", part: "Chip"}])); await S.refresh(); assert.deepEqual([graphReads, plans], [[], checked]);
  const route = board.items.find(i => i.id === "route"), origNet = route.net, prevPlan = fullPlan();
  edit(() => { route.net = "ALTERNATE"; }); assert.notDeepEqual(fullPlan().map(c => c.action), prevPlan.map(c => c.action));
  for (const fn of [() => {}, () => moveHistory(-1), () => moveHistory(1), () => edit(() => { route.net = origNet; })]) { fn(); assertStatus(project, board, await S.refresh()); }
  const fp = board.items.find(i => i.id === "board-gate"), origId = fp.id, origRef = fp.ref; edit(() => { fp.id = "renamed-footprint"; fp.ref = "U9"; });
  for (const fn of [() => {}, () => moveHistory(-1), () => moveHistory(1), () => edit(() => { fp.id = origId; fp.ref = origRef; })]) { fn(); assertStatus(project, board, await S.refresh()); }
  const beforeSettings = plans; edit(() => { project.parameters = {...project.parameters, DrawingTitle: "Test board"}; });
  assertStatus(project, board, await S.refresh()); assert.equal(plans, beforeSettings + 1);
  edit(() => { shared.footprint.pads[0].number = "2"; }); assert.ok((await S.refresh()).count === fullPlan().length && plans > checked && !graphReads.length);
  edit(() => { shared.footprint.pads[0].number = "1"; shared.symbol.pins[0] = {...shared.symbol.pins[0], x: 2}; }, false);
  assert.deepEqual([J.documentVersions(sheet, project), (await S.refresh()).count, J.unrecorded()], [null, fullPlan().length, true]);
  J.record(project); assert.equal((await S.refresh()).count, fullPlan().length);

  // Superseded lazy load & positional link fallback
  const engine = globalThis.WaffleECO; let finish;
  await withGlobals({WaffleECO: undefined, WaffleLazy: {need: () => new Promise(r => { finish = r; })}, setTimeout: () => 0}, async () => {
    const loading = S.refresh(true), beforeLoad = plans; assert.equal(typeof finish, "function");
    edit(() => { shared.symbol.pins[0].x = 9; }); finish(engine); await loading; assert.equal(plans, beforeLoad);
  });
  assert.equal((await S.refresh()).count, fullPlan().length); const bp = board.items.find(i => i.id === "board-unrelated"), saved = [unrelated.link, bp.link, board.sync, unrelated.x];
  edit(() => { unrelated.link = bp.link = ""; board.sync = {...board.sync, locations: {[bp.id]: {sheet: untouched.id, x: unrelated.x, y: unrelated.y}}}; });
  await S.refresh(); const posPlans = plans; edit(() => { unrelated.x += 10; }); await S.refresh(); assert.equal(plans, posPlans + 1);
  edit(() => { [unrelated.link, bp.link, board.sync, unrelated.x] = saved; }); await S.refresh();

  // Timers, occlusion, idle slices, refill overlap, WaffleFollow paint wait, replacement & SHOWN
  const timers = new Map(), idle = new Map(), power = WafflePower; let serial = 0, loads = 0;
  const runOne = q => { assert.equal(q.size, 1); const [id, fn] = q.entries().next().value; q.delete(id); fn(); };
  const waiting = () => timers.size + idle.size + page.jobs.size, check = () => { assert.equal(page.jobs.size, 1); page.settle(); };
  const cover = () => power.host({occluded: true}), uncover = () => power.host({occluded: false}); const settled = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
  await withGlobals({
    setTimeout: (fn, delay) => (fn.delay = delay, timers.set(++serial, fn), serial), clearTimeout: id => timers.delete(id),
    WaffleIdle: {idle: fn => (idle.set(++serial, fn), serial), cancel: id => idle.delete(id)}, WaffleECO: undefined, WaffleLazy: {need: async () => (++loads, engine)}
  }, async () => {
    power.setMode("always"); cover(); uncover(); assert.equal(timers.size, 0); const beforeGeom = plans;
    for (let i = 0; i < 8; i++) { edit(() => { route.points[1][1] += 1; }); hostListeners.get("edit")(); assert.equal(waiting(), 0); }
    hostListeners.get("document")(); cover(); edit(() => { route.points[1][1] += 1; }); hostListeners.get("edit")(); uncover();
    assert.deepEqual([waiting(), plans], [0, beforeGeom]); assertStatus(project, board, S.state()); edit(() => { shared.symbol.pins[0].x = 2; }); hostListeners.get("edit")();
    const oldTimer = timers.values().next().value; assert.equal(oldTimer.delay, 1800); cover(); assert.equal(timers.size, 0); oldTimer(); assert.equal(page.jobs.size, 0);
    edit(() => { shared.symbol.pins[0].x = 2; }); hostListeners.get("edit")(); hostListeners.get("edit")(); assert.equal(timers.size, 0);
    uncover(); runOne(timers); assert.ok(page.jobs.has("sync-status")); cover(); assert.equal(page.jobs.size, 0); page.settle(); assert.equal(loads, 0);
    uncover(); runOne(timers); check(); await Promise.resolve(); await Promise.resolve(); assert.deepEqual([loads, S.state().count, waiting()], [1, fullPlan().length, 0]);
    edit(() => { shared.symbol.pins[0].x = 9; }); const prevPlans = plans, dateNow = Date.now; let elapsed = 0; Date.now = () => (elapsed += 12);
    try { const sliced = S.refresh(); assert.equal(idle.size, 1); cover(); assert.equal(idle.size, 0); await sliced; } finally { Date.now = dateNow; }
    assert.equal(plans, prevPlans); uncover(); runOne(timers); check(); await Promise.resolve(); await Promise.resolve();
    assert.deepEqual([S.state().count, plans], [fullPlan().length, prevPlans + 1]);
    const refill = (named = true) => {
      board.pcbDrawing.pours = [{net: "GND", layer: "Top", data: String(revision)}]; revision++; refills++;
      if (named) J.record(project, {doc: board, items: [], fields: ["pcbDrawing", "sourcePourSignature"]}); else J.touch(project, undefined); hostListeners.get("edit")({source: "pours"});
    };
    edit(() => { board.pcbDrawing = {annotations: {}, pours: []}; }); await S.refresh(); let compare;
    globalThis.WaffleECO = {...engine, planAsync: async (p, o, c) => { plans++; await new Promise(r => { compare = r; }); return E.planAsync(p, o, c); }};
    for (const hidden of [false, true]) {
      const from = plans; edit(() => { shared.symbol.pins[0].x = hidden ? 9 : 2; }); hostListeners.get("edit")({});
      const wait = timers.keys().next().value; refill(); assert.equal(timers.keys().next().value, wait); runOne(timers); check(); await settled(); assert.equal(plans, from + 1);
      if (hidden) { route.net = "HIDDEN"; J.touch(project); J.sync(project); idle.clear(); } refill(); refill(); compare(); await settled();
      if (hidden) { runOne(timers); check(); await settled(); compare(); await settled(); }
      assert.deepEqual([plans, waiting()], [from + (hidden ? 2 : 1), 0]); assertStatus(project, board, S.state()); refill(); assert.equal(waiting(), 0);
    }
    for (const known of [true, false]) {
      const from = plans; edit(() => { shared.symbol.pins[0].x = known ? 2 : 9; }); hostListeners.get("edit")({}); runOne(timers);
      if (!known) J.touch(project); assert.equal(!!J.documentVersions(board, project), known); check(); idle.clear(); await settled(); J.sync(project); assert.equal(plans, from + 1);
      route.net = known ? "UNNAMED" : "UNKNOWN"; refill(false); compare(); await settled();
      J.sync(project); idle.clear(); runOne(timers); check(); await settled(); compare(); await settled();
      assert.deepEqual([plans, waiting()], [from + 2, 0]); assertStatus(project, board, S.state());
    }
    globalThis.WaffleECO = engine; WaffleFollow.edit(); edit(() => { route.net = "ALTERNATE"; }); WaffleFollow.resume();
    hostListeners.get("edit")(); runOne(timers); assert.equal(page.asked, "paint"); cover(); assert.equal(page.jobs.size, 0); page.settle();
    uncover(); runOne(timers); check(); await Promise.resolve(); assertStatus(project, board, S.state()); assert.equal(waiting(), 0);
    cover(); activeProject = A.clone(project); activeBoard = activeProject.documents.find(d => d.id === board.id);
    activeBoard.name = "Replacement board"; activeDefs = defsOf(activeProject); revision++;
    assert.equal(J.documentVersions(activeBoard, activeProject), null); hostListeners.get("replace")(); assert.equal(waiting(), 0);
    uncover(); const prev = plans, explicit = S.refresh(true); assert.equal(plans, prev + 1); assertStatus(activeProject, activeBoard, await explicit); assert.equal(waiting(), 0);
    hostListeners.get("replace")(); const replaced = [...timers.values()].map(t => t.delay); hostListeners.get("change")?.(Object.freeze({shown: true}));
    assert.deepEqual([[...timers.values()].map(t => t.delay), replaced.length], [replaced, 1]); timers.clear();
  });

  // Two boards with stored scopes & shared fallback
  const two = A.project("Two boards", project.library), [main, mainBoard] = two.documents;
  const cart = A.sheet("schematic", "Cartridge"), cartBoard = A.sheet("pcb", "Cartridge board"); two.documents.push(cart, cartBoard); const twoDefs = defsOf(two);
  for (const [s, b, ref] of [[main, mainBoard, "U1"], [cart, cartBoard, "U2"]]) {
    const pt = {...A.instantiate(two, twoDefs.get("other"), [0, 0]), ref}; s.items.push(pt);
    b.items.push({...A.instantiate(two, twoDefs.get("other"), [10, 10], 0, pt), id: "board-" + ref});
  }
  mainBoard.sync = {scope: [main.id]}; cartBoard.sync = {scope: [cart.id]}; activeProject = two; activeBoard = cartBoard; activeDefs = twoDefs; revision++;
  U.reset(); U.mark(two, {current: cartBoard.id}); J.record(two);
  const record = fn => { const b = U.mark(two, {current: cartBoard.id}); fn(); U.checkpoint([], [], b); J.record(two); revision++; };
  const scoped = await S.refresh(true); assert.equal(scoped.count, 0); assertStatus(two, cartBoard, scoped);
  delete cartBoard.sync; revision++; assert.equal((await S.refresh(true)).count, 0);
  delete mainBoard.sync; revision++; assert.equal((await S.refresh(true)).count, 0); assertStatus(two, cartBoard, S.state());
  const u3 = {...A.instantiate(two, twoDefs.get("other"), [20, 0]), ref: "U3"}; record(() => cart.items.push(u3)); assert.ok((await S.refresh()).count > 0);
  record(() => mainBoard.items.push({...A.instantiate(two, twoDefs.get("other"), [20, 10], 0, u3), id: "board-U3"})); assert.equal((await S.refresh()).count, 0);
  console.log("PASS sync-status");
});
