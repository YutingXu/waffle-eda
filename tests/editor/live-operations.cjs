"use strict";
// What is live on the canvas, and what changes under it. Every kind of live operation (a tool with something laid, a
// drag of the editor's own or of a module's, a drop that waits for the router) meets every way the draft, the
// document, the project, the lock or the held object can change before it ends. The same change made with nothing
// live is the control. Afterwards, once the pointer is let go and Escape pressed:
//  - the draft the operation was not begun in holds what the control holds, whether it is open or parked;
//  - its own draft differs from the control in the operation's own object alone, and that is there whole or not at all;
//  - an edit of the held object is still there;
//  - a drop that was made lands, except on another window's design;
//  - what an edit put back and took up again lands as it does undisturbed: the place, the turns, the text, the size;
//  - a drag of what a file changed is cancelled, and what the file has stays, also when Undo takes back the drop;
//  - copper that lands by itself has no route laid again;
//  - an operation that left nothing was cancelled, and the status line said so;
//  - what a tool has laid is in its own draft once a revision command or the release checks have run;
//  - on every board of a draft that is open, a dimension another program left behind is where its vias are;
//  - Undo takes back each step (strict: an undeclared write throws).
//  - what is only read late from its folder does not put a drag back;
// It is longer than the time a suite has: this file runs every other way (PART=1/2), live-operations-more.cjs the rest.
// PART=2/4 runs the second quarter of the ways. ONLY=<text> runs the pairs whose "kind / way" contains it, of all
// ways, and prints what each did.
// Run: node tests/editor/live-operations.cjs; node tests/editor/live-operations-more.cjs
const assert = require("node:assert/strict");
const {setup} = require("../integration/integration.cjs");

const pads = [1, 2].map((n, k) => ({number: String(n), name: String(n), x: 0, y: k * 2.54, w: .6, h: .6, shape: "rect", layer: "Top"}));
const DEF = {id: "c1", name: "CONN", category: "J", prefix: "J", value: "C", symbol: {pins: pads.map((p, k) => ({number: p.number, name: p.name, x: -5.08, y: k * 2.54})), shapes: [{kind: "path", points: [[-5.08, -2], [5.08, -2], [5.08, 5], [-5.08, 5]], closed: true}]}, footprint: {pads, shapes: []}};
const part = (id, x, y) => ({id, kind: "part", def: "c1", ref: id.toUpperCase(), value: "C", x, y, angle: 0, layer: "Top", pinNets: {1: "A", 2: "B"}});

require("../support/async-suite.cjs")(async () => {
  const {window, document, folders, openPanel} = await setup({demo: false});
  globalThis.ATRIUM_UNDO_VERIFY = "throw";
  const H = WaffleNavHost, canvas = H.canvas(), wait = ms => new Promise(done => setTimeout(done, ms));
  await WaffleLazy.need(["WaffleRevisionStore", "WaffleRevisionsUI", "WaffleUndoStore", "WaffleRouter", "WafflePCBDrawUI", "WaffleRooms", "WaffleDrawing", "WaffleDrawingUI", "WafflePanel", "WafflePanelUI", "WaffleSyncStatus", "WaffleLengthUI", "WafflePastePlan", "WaffleSchFields", "WafflePCBDraw", "WaffleOutputJobs", "WaffleReleaseUI", "WaffleView3DEdit", "WaffleBusRoute"]);
  const R = WaffleRevisionStore, RUI = WaffleRevisionsUI;
  const statusNode = document.getElementById("status");
  let said = [];
  new window.MutationObserver(() => said.push(statusNode.textContent)).observe(statusNode, {childList: true, characterData: true, subtree: true});
  const fire = (at, type, [clientX, clientY], more) => {
    const e = new window.Event(type, {bubbles: true, cancelable: true});
    Object.assign(e, {button: 0, buttons: type === "pointerup" ? 0 : 1, pointerId: 1, pointerType: "mouse", clientX, clientY, ...more});
    at.dispatchEvent(e);
  };
  const send = (type, p, more) => fire(canvas, type, H.view().worldToScreen(p), more);
  const key = (name, code = name) => { for (const type of ["keydown", "keyup"]) { const e = new window.Event(type, {bubbles: true, cancelable: true}); Object.assign(e, {key: name, code}); canvas.dispatchEvent(e); } };
  const click = p => { send("pointermove", p, {buttons: 0}); send("pointerdown", p); send("pointerup", p); };
  const hover = p => send("pointermove", p, {buttons: 0});
  // first, last: keys held at its first and its last movement.
  const press = (from, to, {first, last} = {}) => { hover(from); send("pointerdown", from); send("pointermove", [(from[0] + to[0]) / 2, (from[1] + to[1]) / 2], first); send("pointermove", to, last); };
  const doc = id => H.project().documents.find(d => d.id === id), item = (d, id) => doc(d).items.find(i => i.id === id);
  const act = async action => { H.act(action); await wait(5); };
  const choose = async (...ids) => { H.select(ids, ids[0]); await wait(5); };

  // One project: a board, a sheet, a drawing and a panel, in draft B with draft A parked. Each run opens a copy.
  const project = Waffle.project("Live", [DEF]), sheet = project.documents.find(d => d.kind === "schematic"), board = project.documents.find(d => d.kind === "pcb");
  Object.assign(sheet, {id: "sheet", items: [part("a", 60, 40), {id: "w", kind: "wire", points: [[20, 60], [40, 60]]},
    {id: "note", kind: "textframe", x: 90, y: 70, w: 30, h: 20, text: "Note"}, {id: "frame", kind: "textframe", role: "frame", x: 20, y: 85, w: 30, h: 15, text: "Frame"}, {id: "inside", kind: "wire", points: [[30, 92], [40, 92]]}]});
  // (An angle and an arc as they are drawn: a file rounds them, and keeps them within one turn.)
  const arc = {kind: "arc", c: [30, 45], r: 3, start: -400 / 3, end: -100 / 3, ccw: true}, arcPoints = Waffle.arcProjection(arc, 5).map(p => p.map(v => +v.toFixed(6))), body = {type: "extruded", layer: "Mechanical", side: "Top", ownerSide: "Top", sourceRecord: "b", minZ: 0, maxZ: 2, rings: [[[-1, -1], [1, -1], [1, 1], [-1, 1]]]};
  Object.assign(board, {id: "board", grid: .5, outline: [[0, 0], [120, 0], [120, 80], [0, 80]], items: [part("j1", 20, 60), {id: "tail", kind: "track", points: [[60, 40], [70, 40]], width: .2, layer: "Top", net: "A"}, {...part("j4", 60, 40), angle: 100 / 3, bodies3d: [body]}, {id: "arc", kind: "graphic", layer: "Top", points: arcPoints, width: .2, arc}, {...part("j2", 40, 60), refAt: [6, -6]}, part("j3", 20, 95),
    {id: "v", kind: "via", x: 60, y: 60, diameter: 1, drill: .5, layer: "Multi", net: "GND"}, {id: "far", kind: "via", x: 110, y: 70, diameter: 1, drill: .5, layer: "Multi", net: "GND"},
    {id: "farther", kind: "via", x: 115, y: 70, diameter: 1, drill: .5, layer: "Multi", net: "GND"},
    {id: "g", kind: "graphic", layer: "Top", points: [[80, 10], [100, 10], [100, 25], [80, 25]], fill: true, closed: true, width: 0},
    {id: "long", kind: "track", points: [[5, 5], [45, 5]], width: .2, layer: "Top", net: "A"},
    {id: "wall", kind: "track", points: [[25, 69.8], [55, 69.8]], width: .2, layer: "Top", net: "W"},
    ...[1, 2].map(n => ({id: "bus" + n, kind: "track", points: [[22, 65 + n], [24, 65 + n]], width: .2, layer: "Top", net: "BUS" + n})),
    {id: "snake", kind: "track", points: [[5, 30], [45, 30]], width: .2, layer: "Top", net: "S"}]});
  WaffleRooms.add(board, {points: [[80, 40], [100, 40], [100, 55], [80, 55]], name: "Power"});
  board.rooms[0].id = "room";
  board.sync = {...board.sync, clusters: [{name: "Power", ids: ["j3"]}]};
  WaffleLength.applyPlan(board, WaffleLength.tuneNet(board, new Map([["c1", DEF]]), "S", {target: 44}).plan);
  const [{id: meander}] = board.lengthTuning.meanders;
  board.lengthTuning.groups.push({name: "Match", members: ["A"], target: 56});
  const drawing = WaffleDrawing.create(project, {preset: "empty", name: "Drawing"});
  project.documents.push(Object.assign(drawing, {id: "drawing"}));
  const [ox, oy] = WaffleDrawing.sheetOrigins(drawing.drawing)[0];
  project.documents.push(Object.assign(WafflePanel.create(project, {board: board.id, cols: 2, rows: 2}), {id: "panel"}));
  await H.replaceProject(project, {force: true, copy: true, dirty: false});
  await wait(50);
  assert.ok(await RUI.newFrom({}, ""), statusNode.textContent);
  H.selectDocument("drawing"); await act("drawing-line");
  click([ox + 30, oy + 230]); click([ox + 80, oy + 230]); key("Enter"); await act("select");
  H.selectDocument("board");
  await openPanel("messages"); // (the Properties panel would be built again at every step)
  const A = H.project().revision.id;
  await H.requireRevisions();
  // Another program made B from A, and left the dimension behind in both.
  const fixture = Waffle.clone(H.project()), behind = [[107, 70], [115, 70]];
  fixture.documents.find(d => d.id === "board").items.push({...WafflePCBDraw.dimensionItem("aligned", behind, {offset: 2, refs: ["far", "farther"].map(id => ({id}))}), id: "dimension"});
  const B = WaffleRevisionRecord.allow(() => R.newFrom(fixture, null), fixture).id;
  const router = globalThis.WaffleRouter, lazy = globalThis.WaffleLazy;
  let releaseRouter = () => {};
  // The router module is still loading, until releaseRouter().
  const holdRouter = () => {
    const loaded = new Promise(done => { releaseRouter = () => { globalThis.WaffleRouter = router; globalThis.WaffleLazy = lazy; releaseRouter = () => {}; done(); }; });
    globalThis.WaffleRouter = undefined;
    globalThis.WaffleLazy = {...lazy, need: names => [names].flat().includes("WaffleRouter") ? loaded : lazy.need(names)};
  };

  // The 3D view's own drag control, on a view that sees j4 alone from straight above, 1 px to the mm. (jsdom has no WebGL
  // to open the view.)
  let view3D;
  await WaffleLazy.need("Waffle3D");
  const canvas3D = document.body.appendChild(document.createElement("canvas")), above = (z, x, y) => [x, -y, z];
  canvas3D.addEventListener("pointerdown", e => view3D.onPointerDown(e, [e.clientX, e.clientY]));
  globalThis.Waffle3D = {...Waffle3D, close(stage) { if (stage === view3D?.stage) { view3D.dispose(); view3D = null; } }, open(ctx) {
    view3D = {stage: ctx.stage, ...WaffleView3DEdit.attach({ctx, canvas: canvas3D, scene: () => ({thickness: 1.6, batches: [{kind: "component", box: [0, 0, 0, 1, 1, 1], instances: [{id: "j4", matrix: Float32Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1])}]}]}),
      pickAt: (...p) => ({inst: {kind: "component", id: "j4"}, point: above(1.6, ...p)}), rayAt: (...p) => view3D.level ? {o: [0, -40, 1.6 + p[0] - 60], d: [1, 0, 0]} : {o: above(50, ...p), d: [0, 0, -1]},
      selected: () => H.selection(), select: ids => H.select(ids, ids[0]), recolor() {}, refresh() {}, invalidate() {}, hudText() {}})};
  }};

  // ------------------------------------------------------------ what can be live
  // on: its document; start: begins it; owns: the objects it writes ("new": it adds one); held: another change to what
  // it holds, told by "seen"; end: the click that ends it, when letting go does not.
  const change = (d, id, fields, seen) => ({touched: () => [{doc: doc(d), items: [item(d, id)]}], write: p => Object.assign(p.documents.find(x => x.id === d).items.find(i => i.id === id), fields),
    seen: p => seen ? seen(p.documents.find(x => x.id === d).items.find(i => i.id === id)) : Object.entries(fields).every(([k, v]) => JSON.stringify(p.documents.find(x => x.id === d).items.find(i => i.id === id)[k]) === JSON.stringify(v))});
  const field = (d, name, write, seen) => ({touched: () => [{doc: doc(d), items: [], fields: name}], write: p => write(p.documents.find(x => x.id === d)), seen: p => seen(p.documents.find(x => x.id === d))});
  const screen = (world, dx, dy) => { const s = H.view().worldToScreen(world); return H.view().screenToWorld([s[0] + dx, s[1] + dy]); };
  const draw = (on, tool, ...points) => ({on, owns: ["new"], lays: true, async start() { await act(tool); points.forEach((p, k) => k < points.length - 1 ? click(p) : hover(p)); }});
  const drag = (on, ids, from, to, held, {keys, ...more} = {}) => ({on, owns: [ids[0]], held, async start() { await choose(...ids); press(from, to, keys); }, ...more});
  const pressed = (id, from, to, held) => ({on: "sheet", owns: [id], held, unmoved: true, end: () => { hover(to); send("pointerup", to); }, async start() { await choose(id); send("pointerdown", from); }});
  const corner = (points, at) => JSON.stringify(points).includes(JSON.stringify(at));
  const pushing = begin => ({on: "board", owns: ["new", "wall"], lays: true, held: change("board", "wall", {points: [[25, 69.8], [58, 69.8]]}, i => corner(i.points, [58, 69.8])), async start() {
    await begin();
    for (let k = 0; k < 9 && H.routeTool().state().mode !== "push"; k++) H.executeKey("route-conflict");
    click([30, 69.5]); click([45, 69.5]); hover([45, 68]);
  }});
  const KINDS = {
    "a line": draw("board", "pcb-line", [60, 20], [70, 20], [70, 30]),
    "a dimension": {...draw("board", "pcb-dim-linear", [60, 20], [70, 20], [65, 25]), lays: false, end: () => click([65, 25])}, // (it is whole with its last point)
    "a route": draw("board", "route", [20, 60], [30, 60], [30, 70]),
    "a route that pushes a track": pushing(async () => { await act("route"); click([20, 62.54]); }),
    "a bus that pushes a track": pushing(async () => { await choose("bus1", "bus2"); await act("route-bus"); await wait(20); }),
    "length tuning": {on: "board", owns: ["long", "lengthTuning"], held: change("board", "long", {points: [[5, 5], [48, 5]]}), end: () => click([35, 7]), async start() { await act("length-tune"); click([15, 5]); hover([25, 7]); hover([35, 7]); }},
    "a meander's handle": {on: "board", owns: ["new", "snake", "lengthTuning"], held: field("board", ["lengthTuning"], d => { d.lengthTuning.meanders[0].name = "X"; }, d => d.lengthTuning.meanders[0].name === "X"), async start() {
      const def = WaffleLength.meanderById(H.doc(), meander), {a: [x, y], window: [end]} = def.source;
      await choose(...WaffleLength.meanderItems(H.doc(), def).map(i => i.id)); press([x + end, y], [x + end + 2, y]); assert.equal(H.liveTool()?.name, "meander resize"); }},
    "a wire": draw("sheet", "route", [20, 20], [40, 20], [40, 30]),
    "a schematic line": draw("sheet", "sch-line", [20, 20], [40, 20], [40, 30]),
    "a drawing line": {on: "drawing", owns: ["drawing.lines"], lays: true, async start() { await act("drawing-line"); click([ox + 30, oy + 100]); click([ox + 80, oy + 100]); hover([ox + 80, oy + 140]); }},
    "a move": drag("board", ["v"], [60, 60], [64, 66], change("board", "v", {net: "X"})),
    // (A move holds what it began with, whatever is selected meanwhile.)
    "a turned move with its track, everything selected meanwhile": drag("board", ["j4"], [60, 40], [54, 46], change("board", "j4", {value: "X"}), {owns: ["j4", "tail", "new"], async start() { await choose("j4"); press([60, 40], [54, 46]); await act("select-all"); key(" ", "Space"); }}),
    "a turned move in 3D, from below and without its track": {view: true, on: "board", owns: ["j4"], held: change("board", "j4", {value: "X"}), end: () => fire(canvas3D, "pointerup", [66, 46]), async start() {
      H.executeKey("flip-board"); await choose("j4"); await act("view-3d"); view3D.command("move-object"); fire(canvas3D, "pointerdown", [60, 40]); fire(canvas3D, "pointermove", [66, 46]); view3D.command("rotate-cw"); }},
    "a track end's move": drag("board", ["long"], [45, 5], [50, 8], change("board", "long", {net: "X"})),
    "a track's move begun with Alt, which does not slide it": drag("board", ["long"], [25, 5], [27, 9], change("board", "long", {net: "X"}), {keys: {first: {altKey: true}}}),
    "a drawn arc's move": drag("board", ["arc"], arcPoints[arcPoints.length >> 1], [34, 50], change("board", "arc", {width: .3})),
    "a designator's move, off the grid with Ctrl": drag("board", ["j2"], [46.2, 53.8], [54.13, 60.17], change("board", "j2", {value: "X"}), {keys: {last: {ctrlKey: true}}}),
    "a sheet label's turned move": {on: "sheet", owns: ["a"], held: change("sheet", "a", {value: "X"}), async start() {
      const {at} = WaffleSchFields.find(H.doc(), H.defs(), {id: "a", key: "ref"}); press(at, [at[0] + 8, at[1] - 6]); key(" ", "Space"); assert.equal(H.drag()?.kind, "text"); }},
    "a note's size": drag("sheet", ["note"], [120, 90], [130, 100], change("sheet", "note", {text: "X"})),
    // (Pressed: the pointer has not moved yet, and what it took hold of can change before it does.)
    "a wire's segment, pressed": pressed("w", [30, 60], [35, 66], change("sheet", "w", {points: [[20, 60], [44, 60]]}, i => corner(i.points, [44, 60]))),
    "a note's size, pressed": pressed("note", [120, 90], [130, 100], change("sheet", "note", {h: 26}, i => i.h >= 26)),
    "a frame's move with what is in it, Ctrl pressed on the way": {on: "sheet", owns: ["frame", "inside"], held: change("sheet", "frame", {text: "X"}), end: () => click([28, 80]), async start() {
      await choose("frame"); await act("move-selection"); if (H.tool() === "pick-point") click([20, 85]); await wait(2); hover([24, 82]); send("pointermove", [28, 80], {buttons: 0, ctrlKey: true}); }},
    "a sheet part's turned move, everything selected meanwhile": drag("sheet", ["a"], [65.08, 42], [75.24, 52.16], change("sheet", "a", {value: "X"}), {async start() {
      await choose("a"); press([65.08, 42], [75.24, 52.16]); await act("select-all"); key(" ", "Space"); }}),
    "a turned move from below, without its track": {on: "board", owns: ["j4"], held: change("board", "j4", {value: "X"}), end: () => click([64, 46]), async start() {
      H.executeKey("flip-board"); await choose("j4"); await act("move-selection"); if (H.tool() === "pick-point") click([60, 40]); await wait(2); hover([64, 46]); key(" ", "Space"); }},
    // (Each time it is taken up again, its module is still loading.)
    "a turned move while a module loads": drag("board", ["j4"], [60, 40], [54, 46], change("board", "j4", {value: "X"}), {owns: ["j4", "tail", "new"], async start() {
      holdRouter(); await choose("j4"); press([60, 40], [54, 46]); key(" ", "Space"); }}),
    "a drop that waits for the router": drag("board", ["j4"], [60, 40], [64, 34], change("board", "j4", {value: "X"}), {owns: ["j4", "tail"], async start() {
      holdRouter(); await choose("j4"); press([60, 40], [64, 34]); send("pointerup", [64, 34]); assert.ok(H.drag()?.finishing, "the drop waits"); }}),
    "a turned and raised drop in 3D that waits for the router": {view: true, on: "board", owns: ["j4", "tail", "new"], held: change("board", "j4", {value: "X"}), async start() {
      holdRouter(); await choose("j4"); await act("view-3d"); view3D.command("view3d-move"); fire(canvas3D, "pointerdown", [60, 40]); fire(canvas3D, "pointermove", [64, 40]); view3D.command("rotate-cw");
      view3D.onKeyDown({key: "z", preventDefault() {}, stopPropagation() {}}); view3D.level = true; fire(canvas3D, "pointermove", [62, 40]); fire(canvas3D, "pointerup", [62, 40]); assert.ok(H.drag()?.finishing, "the drop waits"); }},
    "a placement": {on: "board", owns: ["new"], end: () => click([64, 30]), async start() { await choose("v"); await act("duplicate"); hover([64, 30]); }},
    "a polygon vertex": drag("board", ["g"], [100, 25], [105, 30], change("board", "g", {points: [[82, 12], [100, 10], [100, 25], [80, 25]]})),
    "the board outline": {on: "board", owns: ["outline", "boardShape"], held: field("board", ["outline", "boardShape"], d => WaffleBoardShape.apply(d, WaffleBoardShape.fromPolygon([[2, 2], [120, 0], [120, 80], [0, 80]])), d => corner(d.outline, [2, 2])),
      async start() { await act("board-edit-vertices"); press([120, 80], [125, 85]); }},
    "a room vertex": {on: "board", owns: ["rooms"], held: field("board", ["rooms"], d => { d.rooms[0].points[0] = [82, 42]; }, d => corner(d.rooms[0].points, [82, 42])),
      async start() { await act("room-edit-vertices"); click([90, 43]); await wait(5); press([100, 55], [105, 60]); }},
    "a room": {on: "board", owns: ["rooms"], held: field("board", ["rooms"], d => { d.rooms[0].name = "X"; }, d => d.rooms[0].name === "X"),
      async start() { const from = screen([80, 40], 12, -8); press(from, [from[0] + 6, from[1] + 6]); }},
    "a part group": {on: "board", owns: ["j3", "sync"], held: change("board", "j3", {value: "X"}), async start() {
      const i = item("board", "j3"), b = Waffle.bounds(Waffle.symbolPoints(Waffle.placedFootprint(H.defs(), i, H.doc())).map(p => Waffle.world(p, i))), from = screen([b[0] - 1.2, b[1] - 1.2], 6, -11);
      press(from, [from[0] + 6, from[1] - 6]); }},
    "a drawing object": {on: "drawing", owns: ["drawing.lines"], held: field("drawing", ["drawing"], d => { d.drawing.lines[0].points[0][1] -= 5; }, d => d.drawing.lines[0].points[0][1] !== d.drawing.lines[0].points[1][1]),
      async start() { press([ox + 55, oy + 230], [ox + 75, oy + 210]); }},
    "a panel edit": {on: "panel", owns: ["panel"], held: field("panel", ["panel"], d => { d.panel.rows = 3; }, d => d.panel.rows === 3), async start() {
      const from = WafflePanelUI.handles(WafflePanel.layout(H.project(), H.doc())).find(h => h.kind === "gapx").at; press(from, [from[0] + 8, from[1]]); }}
  };

  // ------------------------------------------------------------ what can happen meanwhile
  // draft: another draft is open after it (copies: made from this one). steps: Undo can take it all back, but for what
  // another program changed (outside). command: it ends what is live first. keeps: what is live stays in the
  // hand and lands as it does undisturbed. folder: in a project folder, where Undo leaves what came from the disk.
  // quiet: the user took it back, or its document with it.
  const requireClosure = H.requireProjectClosure;
  const slowly = (run, ms = 15) => async kind => { H.requireProjectClosure = async o => { await wait(ms); return requireClosure(o); }; try { await run(kind); } finally { H.requireProjectClosure = requireClosure; } };
  const allow = run => { let ok; WaffleRevisionRecord.allow(() => { ok = run(); }, H.project()); return ok; };
  const remove = id => { const p = H.project(); H.edit(() => { p.documents.splice(p.documents.findIndex(d => d.id === id), 1); }, "Delete", [{fields: true}, {doc: doc(id), items: [], fields: true}]); };
  const openA = () => { R.switchTo(H.project(), A); };
  const far = change("board", "far", {net: "FAR"});
  const written = (how, of) => ({needs: "held", run: kind => how(of(kind))});
  const byEdit = c => H.edit(() => c.write(H.project()), "Edit", c.touched());
  const byDerive = c => H.derive(() => c.write(H.project()), {touched: c.touched()});
  // Another window's edit, as its refresh brings it: made on the design without what is live here.
  let atRest;
  const byWindow = async c => { const p = Waffle.clone(atRest); c.write(p); await H.replaceProject(p, {force: true, dirty: false, workspaceMirror: true, document: H.currentId()}); };
  // Another program's, in the project's folder: one commit for each change, with no wait for the window to read it.
  const manifest = "Live.waffle", place = ({path}) => path === manifest ? 2 : path.startsWith("assets/") ? 0 : 1;   // (in a save's order)
  const byDisk = async (...changes) => {
    const session = H.folderProject(), {grant} = session, p = Waffle.clone(atRest), reads = [];
    const files = () => {
      const made = WaffleFormat2Model.fromEditor(p, {manifestPath: manifest});
      return new Map([...made.files, ...made.assets].map(f => [f.path, Buffer.from(f.bytes || WaffleFormat2.serialize(f.file)).toString("base64")]));
    };
    let was = files();
    for (const c of changes) {
      c.write(p);
      const now = files(), gone = [...was.keys()].filter(path => !now.has(path)).map(path => ({path, remove: true}));
      const plan = [...gone, ...[...now].filter(([path, data]) => was.get(path) !== data).map(([path, data]) => ({path, data}))].sort((a, b) => place(a) - place(b));
      const {lease} = await WaffleHost.folderReadLease({grant});
      for (const row of plan) row.expected = was.has(row.path) ? (await WaffleHost.folderRead({grant, lease, paths: [row.path]})).files[0].sha256 : null;
      await WaffleHost.folderCommit({grant, manifest, plan});
      reads.push(session.synchronize([], true));
      was = now;
    }
    await Promise.all(reads);
  };
  const around = [far, {write: p => { p.name = "Renamed"; }}, {write: p => { p.library[0].value = "D"; }}, {write: p => { p.documents.push(Object.assign(Waffle.sheet("schematic", "More"), {id: "more"})); }},
    change("board", "farther", {net: "FAR"}), {write: p => { p.documents.pop(); change("board", "far", {net: "FAR2"}).write(p); }}];
  // (The window goes back to one half, which closes the 3D view in the other.)
  const split = {needs: "view", steps: true, before: async () => { H.selectDocument("sheet"); await act("split-right"); }};
  const WAYS = {
    "New revision": {command: true, draft: true, copies: true, steps: true, run: () => RUI.newFrom({}, "")},
    "Open another draft, once the folder is read": {command: true, draft: true, steps: true, run: slowly(() => RUI.switchDraft({}, A))},
    "begun while the folder is read": {command: true, draft: true, steps: true, late: true},
    "a new revision from the design as another program released it": {draft: true, copies: true, steps: true, outside: ["board/dimension"], run: async () => {
      allow(() => H.derive(() => { item("board", "dimension").points = Waffle.clone(behind); R.freeze(H.project()); }, {touched: H.touchedAll()}));
      assert.ok(await RUI.newFrom({}, null), statusNode.textContent); }},
    "the release checks": {command: true, steps: true, run: async () => { await RUI.release({}); await wait(20); document.querySelector("dialog[open]").close(); }},
    "an edit that opens a draft": {draft: true, steps: true, run: () => allow(() => H.edit(openA, "Open", H.touchedAll))},
    "a draft opened elsewhere": {draft: true, run: () => allow(() => H.derive(openA, {touched: H.touchedAll()}))},
    "another window's draft, opened on disk": {draft: true, folder: true, run: () => byDisk({write: p => WaffleRevisionRecord.allow(() => { R.switchTo(p, A); }, p)})},
    "Undo to another draft": {draft: true, quiet: true, before: () => RUI.switchDraft({}, A), run: async () => { for (let k = 0; k < 9 && H.project().revision.id !== B; k++) { H.act("undo"); await wait(5); } }},
    "another document": {steps: true, run: kind => { H.selectDocument(kind.on === "board" ? "sheet" : "board"); }},
    "its document deleted": {quiet: true, run: kind => remove(kind.on)},
    "the other half of its split window deleted": {...split, run: () => { remove("sheet"); return wait(20); }},
    "the other half of its split window deleted, and an edit before the next frame": {...split, run: () => { remove("sheet"); byEdit(far); }},
    "another project": {run: async () => { const id = H.activeProjectId(); assert.ok(await H.openProject(Waffle.project("Other", [DEF]), {dirty: false})); await wait(5); await H.activateProject(id); }},
    "a release elsewhere": {run: () => H.derive(() => { H.project().revision.status = "released"; }, {touched: [{fields: ["revision"]}]})},
    "an edit of what it holds": written(byEdit, kind => kind.held),
    "a derived change of what it holds": written(byDerive, kind => kind.held),
    "another window's edit of what it holds": written(byWindow, kind => kind.held),
    "a change on disk of what it holds": {...written(byDisk, kind => kind.held), folder: true},
    "a change on disk of the place of what it holds": {needs: "place", folder: true, run: kind => byDisk(kind.place)},
    "what it holds deleted on disk": {needs: "place", folder: true, run: kind => byDisk({write: p => { const d = p.documents.find(x => x.id === kind.on); d.items = d.items.filter(i => i.id !== kind.owns[0]); }})},
    "its document deleted on disk": {quiet: true, folder: true, run: kind => byDisk({write: p => { p.documents.splice(p.documents.findIndex(d => d.id === kind.on), 1); }})},
    "an edit of another object": {...written(byEdit, () => far), needs: null, keeps: true},
    "a grid step and back": {steps: true, keeps: true, run: () => { H.executeKey("grid-next"); assert.ok(H.drag()?.finishing || H.doc().grid !== atRest.documents.find(d => d.id === H.currentId()).grid, "control: another grid"); H.executeKey("grid-next", -1); }},
    "a refill of copper": {keeps: true, copper: true, run: () => H.derive(() => {}, {source: "pours", touched: [{doc: doc("board"), items: []}]})},
    "a derived change of another object": {...written(byDerive, () => far), needs: null, keeps: true},
    "another window's edit of another object": {...written(byWindow, () => far), needs: null},
    "a change on disk of another object": {...written(byDisk, () => far), needs: null, folder: true, steps: true, keeps: true},
    "changes on disk all around it, one after another": {run: () => byDisk(...around), folder: true, steps: true, keeps: true},
    "the rest of the folder read": {unread: true, folder: true, steps: true, keeps: true, run: async () => {
      const {length} = H.project().documents, held = H.drag();
      await requireClosure({purpose: "release"});
      assert.ok(H.project().documents.length > length, "control: something was read"); assert.equal(H.drag(), held, "it is not put back"); }}
  };
  // place: another program moves what the editor's own drag holds. (A part group is moved at its drop, from where it is.)
  for (const kind of Object.values(KINDS)) {
    const at = !kind.owns.includes("sync") && project.documents.find(d => d.id === kind.on).items?.find(i => i.id === kind.owns[0]);
    if (at && "x" in at) kind.place = change(kind.on, at.id, {x: at.x + 1});
  }

  // ------------------------------------------------------------ the matrix
  // A design as its objects: "document/object" to its text. An object that the fixture lacks is "document/new".
  const known = new Set(fixture.documents.flatMap(d => d.items.map(i => d.id + "/" + i.id)));
  // (A file rounds its numbers.)
  const sorted = (key, v) => typeof v === "number" ? +v.toFixed(9) : v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : 1)) : v;
  function objects(design) {
    const out = new Map(), put = (k, v) => { while (out.has(k)) k += "+"; out.set(k, JSON.stringify(v, sorted)); };
    const bare = list => list.map(({id, ...rest}) => rest);
    for (const {id, items, drawing, lengthTuning: tuning, ...fields} of design.documents) {
      for (const {id: own, ...i} of items || []) known.has(id + "/" + own) ? put(id + "/" + own, i) : put(id + "/new", i);
      for (const [k, v] of Object.entries(fields)) if (v !== undefined) put(id + "/" + k, v);
      for (const [k, v] of Object.entries(drawing || {})) put(id + "/drawing." + k, k === "lines" ? bare(v) : v);
      if (tuning) put(id + "/lengthTuning", {...tuning, meanders: bare(tuning.meanders || [])});
    }
    return out;
  }
  const drafts = () => { const p = H.project(); return new Map([...p.revisions.map(r => [r.id, R.designOf(p, r)]), [p.revision.id, p]].map(([id, d]) => [id, objects(d)])); };
  const differs = (a, b) => [...new Set([...a.keys(), ...b.keys()])].filter(k => a.get(k) !== b.get(k));
  const live = () => !!H.liveTool() || !!H.drag();
  // What the hand holds, and how: each field of the drag by its name, with its value where that is a plain one.
  const hand = () => H.drag() && Object.fromEntries(Object.entries(H.drag()).filter(([k, v]) => v != null && k !== "turns").map(([k, v]) => [k, typeof v === "object" || typeof v === "function" ? "set" : v]));

  const idle = WaffleIdle;
  async function run(kind, way, begin) {
    releaseRouter(); globalThis.WaffleIdle = idle;
    await H.replaceProject(Waffle.clone(fixture), {force: true, dirty: false});
    // (A folder opens beside the open project. Left open, more than a hundred were in the Projects panel at the end.)
    for (const {id} of H.sessions()) if (id !== H.activeProjectId()) H.closeProjectEntry(id);
    if (way.folder) {
      await folders.openModel(Waffle.clone(fixture), manifest);
      if (way.unread) { globalThis.WaffleIdle = {...idle, idle() {}}; for (const id of ["board", kind.on]) await H.folderProject().ensureDocument(id); } else await requireClosure({purpose: "release"});
      await H.requireRevisions();
      // Drawn and saved in this window: its numbers are not the file's yet.
      const drawn = ["j4", "arc"].map(id => item("board", id)), from = fixture.documents.find(d => d.id === "board").items;
      H.derive(() => { for (const i of drawn) { const {angle, arc} = Waffle.clone(from.find(o => o.id === i.id)); Object.assign(i, arc ? {arc} : {angle}); } }, {touched: [{doc: doc("board"), items: drawn}]});
      await H.folderProject().save({all: true}); assert.equal(H.isDirty(), false, "control: it is saved");
    }
    await way.before?.(kind);
    H.selectDocument(kind.on); await act("select");
    if (H.view().camera().flipped) H.executeKey("flip-board");
    H.view().fit(H.doc(), H.defs(), "all"); await wait(5);
    const begunIn = H.project().revision.id, before = drafts().get(begunIn), depth = H.undoSteps().history.length;
    const start = async () => { if (!begin) return; await kind.start(); assert.ok(live(), "control: it is live; " + statusNode.textContent); };
    said = []; atRest = Waffle.clone(H.project());
    if (way.late) {
      let release;
      const gate = new Promise(done => { release = done; });
      H.requireProjectClosure = async o => { await gate; return requireClosure(o); };
      let opened;
      try { opened = RUI.switchDraft({}, A); await start(); }
      finally { H.requireProjectClosure = requireClosure; release(); }
      await opened;
    }
    else { await start(); said = []; const held = hand(); await way.run?.(kind); if (way.keeps && held && !held.finishing) assert.deepEqual({...hand(), ...held}, hand(), "nothing of how it is held is lost"); }
    const kept = live(), route = H.routeSessionNow(), restart = route?.restart;
    let again = false;
    if (restart) route.restart = () => { again = true; return restart(); };
    assert.equal(!!view3D?.isDragging(), H.drag()?.id === "3d", "the 3D view and the editor hold the same");
    releaseRouter(); await wait(2);
    kind.end?.(); send("pointerup", [64, 30]); key("Escape"); key("Escape"); await act("select"); await wait(5);
    assert.equal(live(), false, "nothing stays live");
    const out = {begunIn, before, now: drafts(), project: Waffle.clone(H.project()), open: H.project().revision.id, kept, again, said: said.join(" | ")};
    if (way.steps) {
      for (let k = 0; k < 9 && H.undoSteps().history.length > depth; k++) { H.act("undo"); await wait(2); }
      out.undone = drafts().get(begunIn) || new Map();
    }
    return out;
  }
  const only = process.env.ONLY, [nth, parts] = (process.env.PART || (only ? "1/1" : "1/2")).split("/").map(Number), failures = [];
  const undisturbed = new Map(), PAIR_LIMIT = 90000; // (a pair takes 1 to 5 s; one that waits for ever says what for)
  let pairs = 0;
  for (const [wayName, way] of Object.entries(WAYS).filter((_, k) => k % parts === nth - 1)) {
    const controls = new Map();
    for (const [kindName, kind] of Object.entries(KINDS)) {
      const name = kindName + " / " + wayName;
      if (only && !name.includes(only) || way.needs && !kind[way.needs]) continue;
      pairs++;
      console.log(Math.round(performance.now() / 1000) + " s: " + name); // (what a run that is stopped was in: node-suites.sh)
      const late = setTimeout(() => {
        const owed = require("../support/folder-worker.cjs").unanswered();
        console.log("FAIL " + name + " did not end in " + PAIR_LIMIT / 1000 + " s; " + (owed.length ? "the project worker has not answered: " + owed.join(", ") : "the project worker owes no answer"));
        process.exit(1);
      }, PAIR_LIMIT);
      try {
        const same = /held|place/.test(way.needs) ? kindName : kind.on;
        if (!controls.has(same)) controls.set(same, await run(kind, way, false));
        const control = controls.get(same), got = await run(kind, way, true), own = new Set(kind.owns.map(o => kind.on + "/" + o));
        const at = [...got.now].filter(([id]) => id !== got.begunIn), was = [...control.now].filter(([id]) => id !== control.begunIn);
        if (only) console.log(name, "| kept", got.kept, "|", got.said);
        if (way.draft) assert.notEqual(got.open, got.begunIn, "control: another draft is open; " + got.said);
        const mine = differs(control.now.get(control.begunIn), got.now.get(got.begunIn)), strange = mine.filter(k => !own.has(k.replace(/\+*$/, "")));
        at.forEach(([id, design], k) => assert.deepEqual(differs(was[k][1], design), way.copies && id === got.open ? mine : [], "the other draft is as the control's"));
        assert.deepEqual(strange, [], "nothing but its own object changed in its draft");
        if (way.command && kind.lays) assert.ok(!got.kept && mine.length, "what is laid goes in first; " + got.said);
        if (way.draft || !/release/.test(wayName)) for (const {items = []} of got.project.documents) for (const {points} of items.filter(i => i.dimension?.refs))
          assert.deepEqual(points, ["far", "farther"].map(id => items.find(i => i.id === id)).map(v => [v.x, v.y]), "the dimension is where its vias are");
        if (way.needs === "held") assert.ok(kind.held.seen(got.project), "the edit of what it holds is there; " + got.said);
        if (!mine.length && !got.kept && !way.quiet && !kind.unmoved && (way.draft || kindName !== "a placement")) assert.match(got.said, /cancelled|discarded|read-only/i, "it left nothing, and the status says so");
        const ends = way.needs === "place" || way.folder && way.needs === "held" && kind.place && !/router/.test(kindName);
        if (ends) assert.deepEqual([mine, got.kept], [[], false], "what the file has stays; " + got.said);
        if (/router/.test(kindName) && !way.quiet && !ends && !/window/.test(wayName)) assert.ok(mine.length, "a drop that was made lands; " + got.said);
        const goesOn = way.keeps && (way.folder || !/router/.test(kindName));
        if (goesOn) assert.ok(got.kept, "it stays in the hand; " + got.said);
        if (goesOn) {
          if (!undisturbed.has(kindName)) undisturbed.set(kindName, await run(kind, {}, true));
          const {now, before} = undisturbed.get(kindName), landed = now.get(B), here = got.now.get(B), at = design => [...own].map(k => design.get(k));
          assert.notDeepEqual(at(landed), at(before), "control: it lands");
          assert.deepEqual(at(here), at(landed), "it lands as it does undisturbed");
          for (const text of undisturbed.get(kindName).said.match(/Moved [^|]+|Re-routed [^|]+/g) || []) assert.ok(got.said.includes(text), "and says the same: " + text + "; " + got.said);
        }
        if (way.copper) assert.ok(!got.again, "copper alone has no route laid again");
        if (way.steps) assert.deepEqual(differs(way.folder ? control.now.get(control.begunIn) : got.before, got.undone).filter(k => !way.outside?.includes(k)), [], "Undo takes back every step");
      } catch (e) { failures.push(name + ": " + e.message.split("\n").slice(0, 12).join(" ")); if (only) console.log(e.stack); }
      finally { clearTimeout(late); }
    }
  }
  assert.deepEqual(failures, [], failures.length + " of " + pairs + " pairs");
  console.log("PASS " + pairs + " live operations and what changes under them.");
}, {exit: true});
