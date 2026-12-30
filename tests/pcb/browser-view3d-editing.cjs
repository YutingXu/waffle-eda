"use strict";
// Editing in the 3D view gives what the 2D board gives (#609), with real keys and pointer: the same edits made in 2D, in
// 3D and by the MCP command, compared object by object; what 3D refuses changes nothing; and no command of the
// catalogue starts a tool or moves the 2D view behind the 3D one. Then the 2D view flipped and turned: nudge,
// keyboard cursor and marquee follow the screen. Last, what a 3D drag holds, and that 3D shows the document after it.
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const {pathToFileURL} = require("node:url");
const {appFile} = require("../support/app-source-paths.cjs");
const {watch} = require("../support/follow.cjs");
const {openProjectZIP, saveProjectZIP} = require("../support/browser-native-project.cjs");

const URL = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;
const DEF = {id: "d1", name: "R", prefix: "R", symbol: {pins: [], shapes: []}, footprint: {name: "R", pads: [
  {number: "1", x: -1, y: 0, w: .8, h: 1, shape: "rect", layer: "Top"}, {number: "2", x: 1.5, y: 0, w: .8, h: 1, shape: "rect", layer: "Top"}],
  shapes: [{kind: "path", layer: "Silk", points: [[-2, -1], [2, -1], [2, 1]], width: .15}, {kind: "circle", style: "package", x: .25, y: 0, r: 1.65}]}}; // only a drawn package has a body
// The same with a body that can be raised, a little off the middle of its pads' origin.
const BODY = {...DEF, footprint: {...DEF.footprint, bodies3d: [{type: "extruded", layer: "Mechanical 1", side: "Top", ownerSide: "Top", sourceRecord: "b", identifier: "Body", minZ: 0, maxZ: 2, rings: [[[-1.5, -.8], [2, -.8], [2, .8], [-1.5, .8]]]}]}};
const part = (id, x, y, extra) => ({id, kind: "part", def: "d1", ref: id, value: "", x, y, angle: 0, showRef: false, pinNets: {1: "A", 2: "B"}, ...extra});
const track = (id, net, ...points) => ({id, kind: "track", layer: "Top", width: .25, net, points});
const via = (id, x, y) => ({id, kind: "via", x, y, diameter: .8, drill: .4, net: ""});
const MOVE = [8, 3], ONLY_2D = "Press 2 to return to the 2D layout for that command.";
// name: [objects, the selected ones (the first is dragged)]
const BOARDS = {
  "one part": [[part("a", 20, 20)], ["a"]],
  "two parts and a via": [[part("a", 20, 20), part("b", 27, 22, {angle: 30}), via("v", 24, 26)], ["a", "b", "v"]],
  "a routed part": [[part("a", 20, 20), track("ta", "A", [8, 20], [19, 20]), track("tb", "B", [21.5, 20], [40, 20])], ["a"]],
  "two parts joined by a track": [[part("a", 20, 20, {pinNets: {2: "B"}}), part("b", 30, 20, {pinNets: {1: "B"}}), track("tb", "B", [21.5, 20], [29, 20])], ["a", "b"]],
  "a part of a union": [[part("a", 20, 20, {unionId: "u"}), part("b", 30, 20, {unionId: "u"})], []],
  "a locked part": [[part("a", 20, 20, {locked: true}), part("b", 27, 22)], ["a", "b"]],
  "a part beside a locked one": [[part("a", 20, 20), part("b", 27, 22, {locked: true})], ["a", "b"]],
  "a union with a locked part": [[part("a", 20, 20, {unionId: "u"}), part("b", 27, 22, {unionId: "u", locked: true})], ["a", "b"]]
};
// name: [what the pointer moves by, the keys pressed on the way, or at rest]
const EDITS = {
  move: {by: MOVE}, "move and Space": {by: MOVE, keys: ["Space"]}, "move and L": {by: MOVE, keys: ["l"]}, "move, Space, L, Space": {by: MOVE, keys: ["Space", "l", "Space"]},
  "Space and no movement": {by: [0, 0], keys: ["Space"]}, rotate: {action: "rotate-cw", mcp: ["rotate", {angle: 90}]}, flip: {action: "flip-side", mcp: ["flip_side", {}]}
};

// A page with the editor on it and the hands to work it; body(tools) runs the checks.
async function session(browser, efficiency, body, init = () => {}) {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  const errors = [], failures = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });   // what the editor catches in a frame
  page.setDefaultTimeout(30000);
  try {
    await page.addInitScript(efficiency => {
      globalThis.ATRIUM_UNDO_VERIFY = "throw";
      localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.efficiency": efficiency, "general.startPage": "never", "pcb.smartGuides": false, "pcb.snapObjects": false}}));
    }, efficiency);
    await page.addInitScript(init);
    await page.goto(URL);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    await page.evaluate(() => WaffleLazy.need(["WafflePCBEdit", "WaffleStackup", "WafflePastePlan", "WafflePCBDrawUI", "WaffleCanvasInput", "WaffleCamera", "WaffleAltiumKeys", "WaffleAltiumTools", "Waffle3D", "WaffleView3DEdit"]));
    // What the MCP server runs; the app itself does not load it.
    for (const f of ["headless-keeper.js", "legacy-command-contract.js", "commands-headless.js"]) await page.addScriptTag({path: appFile(f)});
    await page.addScriptTag({content: "{const module = {};" + fs.readFileSync(path.join(__dirname, "../support/command-host.cjs"), "utf8") + "globalThis.testCommands = module.exports;}"});
    const frame = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0))));
    const key = async k => { await page.keyboard.press(k); await frame(); };
    const act = async a => { await page.evaluate(a => { WaffleNavHost.act(a); }, a); await frame(); };
    const state = () => page.evaluate(() => ({items: JSON.parse(JSON.stringify(WaffleNavHost.doc().items)), steps: WaffleNavHost.undoSteps().history.length, status: document.querySelector("#status").textContent,
      selection: [...WaffleNavHost.selection()], tool: WaffleNavHost.tool(), camera: (({cx, cy, scale, flipped}) => [cx, cy, scale, flipped])(WaffleNavHost.view().camera())}));
    // flex: the board is flexible, has a bend line, and shares the project with a rigid board that has the same objects.
    async function open(items, selection = [], defs = [DEF], flex = false, board = {}) {
      await page.evaluate(async ({items, selection, defs, flex, board}) => {
        globalThis.Waffle3D?.close();
        const project = Waffle.project("3D", defs), d = project.documents.find(x => x.kind === "pcb");
        Object.assign(d, {grid: .5, outline: [[0, 0], [60, 0], [60, 40], [0, 40]], stackup: WaffleStackup.preset(4), items, ...board});
        if (flex) {
          project.documents.push({...structuredClone(d), id: Waffle.id(), name: "Rigid"});
          d.name = "Flex"; d.stackup.main = {name: "Flex", flex: true}; WaffleRigidFlex.addBend(d, {a: [45, 0], b: [45, 40]}, new Map());
        }
        await WaffleNavHost.openProject(project); await WaffleNavHost.selectDocument(d.id);
        const v = WaffleNavHost.view(); v.restoreCamera({...v.camera(), cx: 30, cy: 20, scale: 14, rotation: 0, flipped: false}); WaffleNavHost.redraw();
        WaffleNavHost.select(selection, selection[0]); WaffleNavHost.canvas().focus();
      }, {items: JSON.parse(JSON.stringify(items)), selection, defs, flex, board});
      await frame();
    }
    const open3D = async () => {
      await act("view-3d");
      await page.waitForFunction(() => { const v = [...Waffle3D.viewers.values()][0]; return v?.stats && v.lastMatrices && !v.pending(); }, null, {timeout: 60000});
      await page.evaluate(() => [...Waffle3D.viewers.values()][0].ensureEdit()); await page.locator(".v3d-canvas").focus();
    };
    const at2 = p => page.evaluate(p => { const h = WaffleNavHost, box = h.canvas().getBoundingClientRect(), s = h.view().worldToScreen(p); return [box.left + s[0], box.top + s[1]]; }, p);
    // Where the body over a board point is on screen, and where it is once it has moved over the board by `by`.
    const at3 = (p, by = [0, 0]) => page.evaluate(([p, by]) => {
      const v = [...Waffle3D.viewers.values()][0], c = v.canvas, r = c.getBoundingClientRect(), project = q => Waffle3D.math.project(v.lastMatrices.vp, q, c.clientWidth, c.clientHeight);
      const hit = v.pickAt(...project([p[0], -p[1], 1.6]), false), from = hit.inst ? hit.point : [p[0], -p[1], 1.6], s = project([from[0] + by[0], from[1] - by[1], from[2]]);
      return [r.left + s[0], r.top + s[1]];
    }, [p, by]);
    const settled = () => page.waitForFunction(() => !WaffleNavHost.drag());
    async function drag(in3D, grab, by, keys = [], end) {
      if (in3D && !await page.evaluate(() => [...Waffle3D.viewers.values()][0].edit().mode() === "move")) await act("view3d-move");
      const at = in3D ? [await at3(grab), await at3(grab, [2, 1]), await at3(grab, by)] : [await at2(grab), await at2([grab[0] + 2, grab[1] + 1]), await at2([grab[0] + by[0], grab[1] + by[1]])];
      await page.mouse.move(...at[0]); await page.mouse.down(); await page.mouse.move(...at[1]); await frame();
      for (const k of keys) await key(k);
      await page.mouse.move(...at[2]); await frame();
      if (end) await end(); else { await page.mouse.up(); await settled(); }
      await frame();
    }
    const turnView = async (yaw, pitch) => { await page.evaluate(c => { [...Waffle3D.viewers.values()][0].camera(c); }, {yaw, pitch}); await frame(); await frame(); };
    const pixel = q => page.evaluate(q => { const v = [...Waffle3D.viewers.values()][0], r = v.canvas.getBoundingClientRect(), s = Waffle3D.math.project(v.lastMatrices.vp, q, v.canvas.clientWidth, v.canvas.clientHeight); return [r.left + s[0], r.top + s[1]]; }, q);
    // Raises the selection by 1 mm, with the part a in hand.
    const lift = async (end, height = 1) => {
      await turnView(-90, 20); await act("view3d-move"); await key("z");
      const top = await page.evaluate(() => { const b = [...Waffle3D.viewers.values()][0].scene().parts.find(i => i.id === "a").box; return [(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, b[5]]; });
      await page.mouse.move(...await pixel(top)); await page.mouse.down(); await page.mouse.move(...await pixel([top[0], top[1], top[2] + .6])); await page.mouse.move(...await pixel([top[0], top[1], top[2] + height])); await frame();
      if (end) await end(); else await page.mouse.up();
      await settled(); await frame();
    };
    const round = v => JSON.parse(JSON.stringify(v), (_, x) => typeof x === "number" ? Math.round(x * 1e6) / 1e6 + 0 : x);
    const plain = items => round(items).map(({link, ...i}) => i).sort((a, b) => a.id < b.id ? -1 : 1);
    const check = async (name, fn) => { try { await fn(); } catch (e) { failures.push(name + ": " + e.message.slice(0, 900)); await page.keyboard.press("Escape"); await page.mouse.up(); } };

    const loosePads = () => page.evaluate(() => { const h = WaffleNavHost, d = h.doc(); return d.items.filter(i => i.kind === "part").flatMap(part => Waffle.pins(part, h.defs().get(part.def), "pcb").filter(p => part.pinNets[p.number] && !d.items.some(t => t.kind === "track" && t.layer === (part.layer || "Top") && [t.points[0], t.points.at(-1)].some(q => Math.hypot(q[0] - p.at[0], q[1] - p.at[1]) < 1e-6))).map(p => part.id + "." + p.number)); });
    await body({page, errors, frame, key, act, state, open, open3D, at2, at3, settled, drag, turnView, pixel, lift, plain, check, loosePads});
    assert.deepEqual(failures, []);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

async function sameAs2D({page, frame, key, act, state, open, open3D, at2, at3, settled, drag, turnView, plain, check, loosePads}) {
  await check("the first drag in 3D waits for the router and takes the tracks along", async () => {
    assert.equal(await page.evaluate(() => !!globalThis.WaffleRouter), false, "not loaded yet");
    await open(BOARDS["a routed part"][0], ["a"]); await open3D(); await drag(true, [20, 20], MOVE);
    const s = await state(), {x, y} = s.items.find(i => i.id === "a"); assert.deepEqual([x, y, s.steps], [28, 23, 1]);
    assert.ok(s.items.some(i => i.kind === "track" && i.net === "A" && i.points.some(p => Math.hypot(p[0] - 27, p[1] - 23) < 1e-6)), "the track reaches the pad");
  });

  // ---- the same edit by every route
  const onlyTable = process.argv.includes("--view3d-table");
  for (const [board, [items, selected]] of Object.entries(BOARDS)) for (const [edit, {by, keys, action, mcp}] of Object.entries(EDITS)) await check(board + ", " + edit, async () => {
    if (keys && items[0].locked) return;      // the press takes hold of nothing, so the keys act at rest
    if (action && !selected.length) return;   // at rest an edit needs a selection; the union is taken by the press
    const ran = [];
    for (const in3D of [false, true]) {
      await open(items, selected); if (in3D) await open3D();
      if (by) await drag(in3D, [20, 20], by, keys); else await act(action);
      ran.push(await state());
    }
    const [flat, solid] = ran, names = ({items, status, steps, selection}) => ({items: plain(items).map(({id, def, ...i}) => i), status, steps, selection: selection.length});
    assert.deepEqual(names(solid), names(flat));
    const locked = items.find(i => i.locked), command = () => page.evaluate(([name, o, ids]) => { const p = JSON.parse(JSON.stringify(WaffleNavHost.project())), d = p.documents.find(x => x.id === WaffleNavHost.doc().id); let error = ""; try { testCommands.run(p, name, {document_id: d.id, ids, ...o}); } catch (e) { error = e.message; } return {items: d.items, error}; }, [...mcp, selected]);
    if (locked) {
      // A locked part is no handle to drag the others by.
      const refused = board === "a union with a locked part" || by && locked.id === "a";
      assert.deepEqual(solid.items.find(i => i.id === locked.id), locked, "it stays");
      // A program that names it is refused, or told that it was skipped.
      if (mcp) {
        const made = await command(), error = edit === "flip" ? /^Locked objects would flip/ : refused ? /^Nothing changed: Grouped objects stay together\. / : /^$/;
        assert.match(made.error, error); assert.deepEqual(made.items.find(i => i.id === locked.id), locked);
        // It ran on the board as the edit above left it.
        (made.error ? assert.deepEqual : assert.notDeepEqual)(made.items, solid.items, made.error ? "a refused command moves nothing" : "the others turn");
      }
      assert.match(solid.status, refused ? /unlock in Inspector$/ : /\(1 locked kept\)/);
      if (refused) { assert.deepEqual(solid.items, items, "nothing moved"); assert.equal(solid.steps, 0); return; }
    }
    assert.equal(solid.steps, 1); assert.notDeepEqual(plain(solid.items), plain(items));
    if (by && /routed|joined/.test(board)) {
      const loose = await loosePads();
      if (board === "a routed part" && keys?.includes("l")) assert.match(solid.status, /2 tracks left behind/); else assert.deepEqual(loose, [], "pads their track does not reach");
    }
    await act("undo"); assert.deepEqual(plain((await state()).items), plain(items), "one undo brings it back");
    if (mcp && !locked) {
      await open(items, selected); const {items: made, error} = await command(); assert.equal(error, "");
      const places = list => plain(list).filter(i => i.kind !== "track").map(i => [i.id, i.x, i.y, i.angle || 0, i.layer || "Top"]);
      assert.deepEqual(places(made), places(solid.items), "the MCP command");
    }
  });

  await check("the 3D picture follows the drag and returns when Escape ends it", async () => {
    await open(BOARDS["a routed part"][0], ["a"]); await open3D(); const before = await state();
    const drawn = () => page.evaluate(() => [...[...Waffle3D.viewers.values()][0].scene().parts.find(i => i.id === "a").matrix].map(v => +v.toFixed(3) + 0)), start = await drawn();
    let held;
    await drag(true, [20, 20], MOVE, ["Space"], async () => { held = await drawn(); await key("Escape"); await page.mouse.up(); });
    assert.notDeepEqual(held.slice(0, 2), start.slice(0, 2), "turned"); assert.equal(await page.evaluate(() => !!WaffleNavHost.drag()), false);
    assert.deepEqual(await drawn(), start); assert.deepEqual((await state()).items, before.items); assert.equal((await state()).steps, before.steps);
    await drag(true, [20, 20], MOVE); const after = await drawn(); assert.deepEqual([after[12] - start[12], start[13] - after[13]].map(v => +v.toFixed(3)), MOVE);
  });
  await check("2 during a 3D drag drops nothing and closes the view", async () => {
    await open(BOARDS["one part"][0], ["a"]); await open3D(); const before = await state();
    await drag(true, [20, 20], MOVE, [], async () => { await key("2"); await page.mouse.up(); });
    assert.deepEqual((await state()).items, before.items); assert.equal(await page.evaluate(() => Waffle3D.isOpen()), false);
  });
  await check("a folded board refuses every edit", async () => {
    const [items, selected] = BOARDS["a routed part"]; await open(items, selected, [DEF], true); await open3D();
    await act("view3d-move"); await page.evaluate(() => [...Waffle3D.viewers.values()][0].fold(1, false));
    for (const a of ["rotate", "rotate-cw", "rotate-ccw", "flip-side", "view3d-rotate", "view3d-move", "move-object", "view3d-snap-face"]) { await act(a); assert.match((await state()).status, /folded/, a); }
    for (const k of ["Space", "l"]) { await key(k); assert.match((await state()).status, /folded/, k); }
    const s = await state(); assert.deepEqual(s.items, items); assert.equal(s.steps, 0); assert.equal(s.tool, "select");
  });
  await check("Fold says which bends cannot fold as drawn", async () => {
    await open(BOARDS["one part"][0], [], [DEF], true);
    await page.evaluate(() => WaffleNavHost.edit(() => { const d = WaffleNavHost.doc(); WaffleRigidFlex.editBend(d, d.stackup.bends[0].id, {b: [45, 36]}, new Map()); }));
    await open3D(); await act("view3d-fold");
    const hud = page.locator(".v3d-hud"), view = page.locator('.v3d-bar button', {hasText: /^View$/});
    assert.match(await hud.textContent(), /does not cut across its flex region, so it cannot fold/);
    await view.click();
    assert.match(await page.locator(".v3d-pop .ui-notice[data-tone=warning]").textContent(), /cannot fold\. Extend the bend line/);
    await page.evaluate(() => [...Waffle3D.viewers.values()][0].togglePop(false)); await act("view3d-fold"); assert.equal(await hud.textContent(), "", "a flat board has nothing to say");
  });
  await check("a folded flex board leaves the other board of its project flat and editable", async () => {
    await open(BOARDS["one part"][0], ["a"], [DEF], true); await open3D();
    const viewer = () => page.evaluate(() => { const v = [...Waffle3D.viewers.values()][0], b = [...v.root.querySelectorAll("button")].find(b => /^(Unf|F)old$/.test(b.textContent)); return {fold: v.foldState(), button: b.hidden ? null : b.textContent}; });
    const show = async name => {
      await page.evaluate(name => WaffleNavHost.selectDocument(WaffleNavHost.project().documents.find(d => d.name === name).id), name);
      if (!await page.evaluate(() => Waffle3D.isOpen())) await open3D();
      await page.waitForFunction(name => { const v = [...Waffle3D.viewers.values()][0]; return v?.doc().name === name && v.lastMatrices && !v.pending(); }, name); await frame();
    };
    await act("view3d-fold"); assert.deepEqual(await viewer(), {fold: 1, button: "Unfold"});
    await show("Rigid"); assert.deepEqual(await viewer(), {fold: 0, button: null});
    await page.evaluate(() => WaffleNavHost.select(["a"], "a")); const angle = (await state()).items[0].angle || 0;
    await page.evaluate(() => [...Waffle3D.viewers.values()][0].ensureEdit()); await act("rotate-cw");
    const s = await state(); assert.doesNotMatch(s.status, /folded/); assert.notEqual(s.items[0].angle || 0, angle, "turned in 3D");
    await show("Flex"); assert.deepEqual(await viewer(), {fold: 1, button: "Unfold"}, "the flex board is as it was left");
  });
  if (onlyTable) return;

  await check("beside another document the tools of the 3D view stand below the tabs", async () => {
    await open(...BOARDS["one part"]); await act("split-counterpart"); await page.locator(".pane-tabs").nth(1).waitFor(); await open3D();
    assert.ok(await page.locator(".v3d-bar").evaluate(bar => { const r = bar.getBoundingClientRect(); return r.height > 0 && [r.top + 1, r.bottom - 1].every(y => bar.contains(document.elementFromPoint(r.left + r.width / 2, y))); }));
    await act("split-close");
  });

  // ---- selection
  await check("a click in 3D takes the whole union, and nothing the selection filter leaves out", async () => {
    await open([...BOARDS["a part of a union"][0], part("c", 45, 20)]); await open3D();
    await page.mouse.click(...await at3([20, 20])); assert.deepEqual((await state()).selection.sort(), ["a", "b"]);
    await page.mouse.click(...await at3([45, 20])); assert.deepEqual((await state()).selection, ["c"]);
    await page.keyboard.down("Control"); await page.mouse.click(...await at3([30, 20])); await page.keyboard.up("Control"); assert.deepEqual((await state()).selection.sort(), ["a", "b", "c"]);
    const shiftClick = async p => { await page.keyboard.down("Shift"); await page.mouse.click(...await at3(p)); await page.keyboard.up("Shift"); return (await state()).selection.sort(); };
    assert.deepEqual(await shiftClick([20, 20]), ["c"], "the union goes as a whole"); assert.deepEqual(await shiftClick([30, 20]), ["a", "b", "c"], "and comes as a whole");
    await page.evaluate(() => WafflePCBEdit.setFilter("parts", false));
    try { await page.mouse.click(...await at3([45, 20])); assert.deepEqual((await state()).selection, []); } finally { await page.evaluate(() => WafflePCBEdit.setFilter("parts", true)); }
  });

  await check("a paste, a stamp and a library part are refused in 3D; a tool ends when the 3D view opens", async () => {
    const [items, selected] = BOARDS["one part"]; await open(items, selected); await act("copy"); await open3D();
    for (const run of [() => act("paste"), () => act("duplicate"), () => act("rubber-stamp"), () => page.evaluate(() => { WaffleNavHost.placeDef(WaffleNavHost.project().library[0], "pcb"); }), () => page.evaluate(() => { WaffleNavHost.routeSelectedNet("A"); })]) {
      await page.evaluate(() => WaffleNavHost.info("Ready")); await run(); await page.waitForFunction(t => document.querySelector("#status").textContent === t, ONLY_2D); assert.equal((await state()).tool, "select");
    }
    await act("view-2d"); await act("pcb-line"); assert.equal((await state()).tool, "pcb-draw"); await open3D(); assert.equal((await state()).tool, "select");
  });
  await check("zoom at the cursor, Flip board and the wheel preferences act on the 3D camera", async () => {
    await open(BOARDS["one part"][0], ["a"]); await open3D(); const flat = (await state()).camera;
    const camera = () => page.evaluate(() => { const {dist, pitch, target} = [...Waffle3D.viewers.values()][0].camera(); return {dist, pitch, target: target.map(v => +v.toFixed(3))}; });
    const was = await camera(); await key("PageUp"); const near = await camera(); assert.ok(Math.abs(near.dist - was.dist / 1.25) < 1e-6); await key("PageDown"); assert.ok(Math.abs((await camera()).dist - was.dist) < 1e-6);
    await act("flip-board"); await page.waitForFunction(p => Math.abs([...Waffle3D.viewers.values()][0].camera().pitch + p) < 1e-6, was.pitch);
    assert.deepEqual((await state()).camera, flat);
    await page.mouse.move(...await at3([20, 20]));
    const roll = async prefs => { await page.evaluate(p => { for (const [k, v] of Object.entries(p)) WaffleCamera.setPref(k, v); }, prefs); const a = await camera(); await page.mouse.wheel(0, 120); await frame(); const b = await camera(); return {zoom: Math.sign(Math.round((b.dist - a.dist) * 1e6)), panned: String(a.target) !== String(b.target)}; };
    try {
      assert.equal((await roll({})).zoom, 1); assert.equal((await roll({"mouse.invertZoom": true})).zoom, -1);
      assert.deepEqual(await roll({"mouse.invertZoom": false, "mouse.wheel": "altium"}), {zoom: 0, panned: true});
    } finally { await page.evaluate(() => { WaffleCamera.setPref("mouse.invertZoom", false); WaffleCamera.setPref("mouse.wheel", "zoom"); }); }
  });
  await check("a menu shows the key that works in the view it opens over", async () => {
    const hints = () => page.evaluate(() => ["flip-side", "view-back", "fit", "view3d-flip"].map(a => WaffleKeymap.hintKey(a, "pcb")));
    await page.evaluate(() => WaffleKeymap.setPreset("modern")); await open(BOARDS["one part"][0], ["a"]);
    try { const flat = await hints(); assert.equal(flat[0], "F"); await open3D(); const solid = await hints(); assert.equal(solid[0], "L"); assert.equal(solid[3], "F"); } finally { await page.evaluate(() => WaffleKeymap.setPreset("altium")); }
    const solid = await hints(); assert.equal(solid[0], "L"); assert.equal(solid[1], "");
  });
  // F flips the view in 3D, so L flips the part there. Without a selection, and in 2D, L is Layers.
  for (const preset of ["modern", "altium"]) await check("L in 3D with the " + preset + " keys flips what is selected or in hand", async () => {
    await page.evaluate(id => WaffleKeymap.setPreset(id), preset);
    const sides = async () => { const s = await state(); return [s.items.map(i => i.layer || "Top").join(), s.steps]; }, layers = page.locator(".vc-panel");
    try {
      await open(BOARDS["one part"][0], ["a"]); await open3D(); await key("l"); assert.deepEqual(await sides(), ["Bottom", 1]); await key("l"); assert.deepEqual(await sides(), ["Top", 2]);
      await open(BOARDS["one part"][0], ["a"]); await open3D(); await drag(true, [20, 20], MOVE, ["l"]); assert.deepEqual(await sides(), ["Bottom", 1]);
      await open(BOARDS["a locked part"][0], ["a", "b"]); await open3D(); await key("l"); assert.deepEqual(await sides(), ["Top,Bottom", 1]); assert.match((await state()).status, /\(1 locked kept\)/);
      await open(BOARDS["a locked part"][0], ["a"]); await open3D(); await key("l"); assert.deepEqual(await sides(), ["Top,Top", 0]); assert.match((await state()).status, /locked/);
      await open(BOARDS["one part"][0]); await open3D(); await key("l"); assert.deepEqual(await sides(), ["Top", 0]); assert.match((await state()).status, /2D/); assert.equal(await layers.isVisible(), false);
      await page.evaluate(() => Waffle3D.close()); await page.evaluate(() => WaffleNavHost.canvas().focus()); await key("l"); await layers.waitFor(); await key("l"); await layers.waitFor({state: "hidden"}); assert.deepEqual(await sides(), ["Top", 0]);
    } finally { await page.evaluate(() => WaffleKeymap.setPreset("altium")); }
  });

  // ---- from below: a turn and a side are the screen's, in 3D as in the flipped 2D view
  await check("rotate and align follow the screen from below; a typed angle and a program go by the board", async () => {
    const rest = async run => { await run(); return (await state()).items.map(i => [i.x, i.y, i.angle || 0]); };
    const pop = async label => { await page.locator(".v3d-pop-actions button", {hasText: label}).click(); await frame(); };
    for (const [pitch, yaw, sign] of [[90, -90, 1], [-90, 90, -1]]) {
      const turned = async run => { await open([part("a", 20, 20)], ["a"]); await open3D(); await turnView(yaw, pitch); return ((await rest(run))[0][2] + 360) % 360; }, clockwise = sign > 0 ? 90 : 270, other = 360 - clockwise;
      for (const [action, turn] of [["rotate", clockwise], ["rotate-cw", clockwise], ["rotate-ccw", other]]) assert.equal(await turned(() => act(action)), turn, action + " " + pitch);
      assert.equal(await turned(() => key("Space")), other, "Space " + pitch);
      assert.equal(await turned(() => drag(true, [20, 20], MOVE, ["Space"])), other, "Space while dragging " + pitch);
      assert.equal(await turned(() => page.evaluate(() => { WaffleNavHost.executeKey("view3d-rotate", 30); })), 30, "typed " + pitch);
      assert.equal(await page.evaluate(() => { const p = JSON.parse(JSON.stringify(WaffleNavHost.project())), d = p.documents.find(x => x.id === WaffleNavHost.doc().id), from = d.items[0].angle || 0; testCommands.run(p, "rotate", {document_id: d.id, ids: ["a"], angle: 90}); return (d.items[0].angle - from + 360) % 360; }), 90, "a program " + pitch);
      for (const [action, x] of [["align-left", sign > 0 ? 20 : 40], ["align-right", sign > 0 ? 40 : 20]]) {
        await page.evaluate(() => WaffleLazy.need("WaffleGuides"));
        await open([via("a", 20, 12), via("b", 28, 20), via("c", 40, 28)], ["a", "b", "c"]); await open3D(); await turnView(yaw, pitch);
        assert.deepEqual((await rest(() => act(action))).map(p => p[0]), [x, x, x], action + " " + pitch);
      }
    }
  });
  await check("Move object in 3D leaves the tracks, Move in 3D takes them along", async () => {
    const [items, selected] = BOARDS["a routed part"];
    for (const [action, stay] of [["move-object", true], ["view3d-move", false]]) {
      await open(items, selected); await open3D(); await act(action); if (stay) assert.match((await state()).status, /without its tracks/);
      await drag(true, [20, 20], MOVE); const s = await state(), {x, y} = s.items.find(i => i.id === "a"); assert.deepEqual([x, y, s.steps], [28, 23, 1], action);
      if (stay) assert.deepEqual(plain(s.items.filter(i => i.kind === "track")), plain(items.filter(i => i.kind === "track")), action); else assert.deepEqual(await loosePads(), [], action);
      await act("undo"); assert.deepEqual(plain((await state()).items), plain(items), action + ": undo"); await act("view-2d");
    }
    // Chosen one after the other, the second takes over; the same one again ends it.
    for (const [first, second, stay] of [["view3d-move", "move-object", true], ["move-object", "view3d-move", false]]) {
      await open(items, selected); await open3D(); await act(first); await act(second); assert.match((await state()).status, stay ? /^3D Move mode.*without its tracks/ : /^3D Move mode.*on the board plane/, second);
      await drag(true, [20, 20], MOVE); const s = await state(), {x, y} = s.items.find(i => i.id === "a"); assert.deepEqual([x, y, s.steps], [28, 23, 1], second);
      assert.equal(JSON.stringify(plain(s.items.filter(i => i.kind === "track"))) === JSON.stringify(plain(items.filter(i => i.kind === "track"))), stay, second + ": the tracks");
      await act(second); assert.match((await state()).status, /^3D Orbit mode/, second + " again"); await act("view-2d");
    }
  });

  // ---- the 2D view flipped and turned
  const turned = [["as it opens", 0, false], ["flipped", 0, true], ["a quarter turn", 90, false], ["turned by 200°", 200, false], ["flipped and turned by 80°", 80, true], ["turned by 45°", 45, false]];
  for (const [name, degrees, flipped] of turned) {
    const look = () => page.evaluate(([rad, flipped]) => { const v = WaffleNavHost.view(), c = v.camera(); v.restoreCamera({...c, flipped, rotation: rad}); WaffleNavHost.redraw(); }, [degrees * Math.PI / 180, flipped]);
    await check("nudge and the keyboard cursor, " + name, async () => {
      await open([part("a", 30, 20)], ["a"]); await look();
      const where = async () => { const i = (await state()).items[0]; return at2([i.x, i.y]); };
      for (const [k, dx, dy] of [["nudge-left", -1, 0], ["nudge-right", 1, 0], ["nudge-up", 0, -1], ["nudge-down", 0, 1]]) {
        const a = await where(); await page.evaluate(k => { const c = WaffleKeymap.command(k); WaffleNavHost.executeKey(c.action, c.param); }, k); await frame(); const b = await where();
        const along = (b[0] - a[0]) * dx + (b[1] - a[1]) * dy, across = Math.abs((b[0] - a[0]) * dy) + Math.abs((b[1] - a[1]) * dx);
        assert.ok(along > 0 && across <= along + .5, k + " moved by " + [b[0] - a[0], b[1] - a[1]].map(Math.round));
        await page.evaluate(k => { const c = WaffleKeymap.command(k.replace("nudge", "cursor")); WaffleNavHost.centerOn([30, 20]); const at = WaffleNavHost.view().worldToScreen(WaffleNavHost.pointer()); WaffleNavHost.executeKey(c.action, c.param); const to = WaffleNavHost.view().worldToScreen(WaffleNavHost.pointer()); globalThis.__step = [to[0] - at[0], to[1] - at[1]]; }, k);
        const step = await page.evaluate(() => globalThis.__step); assert.ok(step[0] * dx + step[1] * dy > 0 && Math.abs(step[0] * dy) + Math.abs(step[1] * dx) <= step[0] * dx + step[1] * dy + .5, "cursor " + k + " " + step.map(Math.round));
        await look();
      }
      const back = (await state()).items[0]; assert.deepEqual([back.x, back.y], [30, 20], "four nudges go round");
    });
    await check("the marquee takes what it shows around, " + name, async () => {
      await open([via("a", 24, 16), via("b", 36, 24), via("c", 30, 20), via("out", 30, 8)]); await look();
      const p = await Promise.all([[24, 16], [36, 24], [30, 20]].map(at2)), out = await at2([30, 8]), xs = p.map(q => q[0]), ys = p.map(q => q[1]);
      const box = [Math.min(...xs) - 14, Math.min(...ys) - 14, Math.max(...xs) + 14, Math.max(...ys) + 14], inside = out[0] > box[0] + 6 && out[0] < box[2] - 6 && out[1] > box[1] + 6 && out[1] < box[3] - 6;
      await page.mouse.move(box[0], box[1]); await page.mouse.down(); await page.mouse.move(box[2], box[3], {steps: 3}); await page.mouse.up(); await frame();
      assert.deepEqual((await state()).selection.sort(), inside ? ["a", "b", "c", "out"] : ["a", "b", "c"]);
    });
  }

  // ---- snapping, nudging and single-layer mode in 2D
  await check("grid snap off moves freely with smart guides on", async () => {
    await page.evaluate(() => { WafflePCBEdit.setSnap("grid", false); WaffleNavHost.act("smart-guides"); });
    try { await open([part("a", 20, 20)], ["a"]); await drag(false, [20, 20], [5.23, 3.17]); const {x, y} = (await state()).items[0]; assert.ok(Math.abs(x - 25.23) < .08 && Math.abs(y - 23.17) < .08 && (x * 2 % 1 || y * 2 % 1), x + ", " + y); }
    finally { await page.evaluate(() => { WafflePCBEdit.setSnap("grid", true); WaffleNavHost.act("smart-guides"); }); }
  });
  await check("a nudge while the pointer holds the part puts it back first", async () => {
    const nudge = () => page.evaluate(() => { const c = WaffleKeymap.command("nudge-right"); WaffleNavHost.executeKey(c.action, c.param); });
    const nudged = async () => { const s = await state(); assert.deepEqual([s.items[0].x, s.items[0].y, s.steps, s.status], [20.5, 20, 1, "Move cancelled."]); };
    await open([part("a", 20, 20)], ["a"]); await drag(false, [20, 20], MOVE, [], async () => { await nudge(); await page.mouse.up(); await settled(); }); await nudged();
    await open([part("a", 20, 20)], ["a"]); await act("move-object"); await page.mouse.click(...await at2([20, 20])); await page.mouse.move(...await at2([24, 22])); await nudge(); await nudged();
  });
  await check("single-layer mode says what it deselects", async () => {
    await open([track("t", "", [10, 10], [20, 10]), {...track("u", "", [10, 14], [20, 14]), layer: "Bottom"}], ["t", "u"]);
    await act("layer-mode"); await act("layer-mode"); const s = await state(); assert.deepEqual(s.selection, ["t"]); assert.equal(s.status, "Active layer only. 1 hidden object no longer selected."); await act("layer-mode");
  });
  // ---- every command while the 3D view covers the board; last, because it runs every toggle
  await check("no command starts a tool or moves the 2D view under the 3D one", async () => {
    const [items, selected] = BOARDS["a routed part"], wrong = [];
    const skip = /^(new|open|save|save-all|save-as|close-project|close-document|reopen-document|print|export|export-pdf|import|discard|extensions|scripting|toggle-console|next-project|prev-project|doc-|doc:|mcp|about|licenses|quick-open|escape$|view-2d|view-planning|undo|redo|split-|select-all$)/;
    const fresh = async () => { await page.evaluate(() => { for (const d of document.querySelectorAll("dialog[open]")) d.close(); }); await page.keyboard.press("Escape"); await open(items, selected); await open3D(); };
    await fresh();
    const commands = await page.evaluate(() => WaffleKeymap.commands().filter(c => !c.focus && !c.run).map(({id, action, param, when}) => ({id, action, param, when: when || ""})));
    let refused = 0;
    for (const c of commands) {
      if (skip.test(c.id) || /schematic$/.test(c.when) && !/pcb/.test(c.when)) continue;
      const before = await state();
      await page.evaluate(c => { WaffleNavHost.executeKey(c.action, c.param); }, c); await frame();
      const after = await state(), only2D = after.status === ONLY_2D;
      if (only2D) refused++;
      if (after.tool !== "select") wrong.push(c.id + " started " + after.tool);
      if (JSON.stringify(after.camera) !== JSON.stringify(before.camera)) wrong.push(c.id + " moved the 2D view");
      const changed = JSON.stringify(after.items) !== JSON.stringify(before.items);
      if (only2D && (changed || after.steps !== before.steps)) wrong.push(c.id + " was refused and done");
      if (changed || after.tool !== "select" || String(after.selection) !== String(before.selection) || await page.evaluate(() => !Waffle3D.isOpen() || !!document.querySelector("dialog[open],.ui-popover:not([hidden]):not(.v3d-pop),.ui-menu:not([hidden])"))) await fresh();
      else await page.evaluate(() => WaffleNavHost.info("Ready"));
    }
    assert.deepEqual(wrong, []); assert.ok(refused > 50, refused + " refused");
  });
}

// What a drag takes hold of, and that the picture then shows the document.
async function asDrawn({page, errors, frame, key, act, state, open, open3D, at2, at3, settled, drag, turnView, pixel, lift, plain, check}) {
  const PLAIN = {...DEF, id: "plain"}, raised = part("a", 20, 20), boxed = part("g", 40, 20, {def: "plain"});
  const openBoth = async selected => { await open([raised, boxed], selected, [BODY, PLAIN]); await open3D(); };
  // The box each component is drawn in, once the view has caught up.
  const drawn = async () => {
    await page.waitForTimeout(400); await page.waitForFunction(() => ![...Waffle3D.viewers.values()][0].pending());
    return page.evaluate(() => Object.fromEntries([...Waffle3D.viewers.values()][0].scene().parts.map(i => [i.id, [...i.box].map(v => +v.toFixed(3) + 0)])));
  };
  const up = box => box.map((v, k) => k % 3 === 2 ? +(v + 1).toFixed(3) : v);

  const TRACKS = {
    "square": [track("ta", "A", [8, 20], [19, 20]), track("tb", "B", [21.5, 20], [40, 20])],
    "angled": [track("tb", "B", [21.5, 20], [33, 24])],
    "bent by hand": [track("tb", "B", [21.5, 20], [21.5, 14], [30, 14], [30, 20], [40, 20])],
    "angled between two others": [track("tb", "B", [21.5, 20], [33, 24]), track("w1", "X", [22.5, 20.95], [32, 24.25]), track("w2", "Y", [22.6, 19.8], [33, 23.35])],
    "curved": [track("tb", "B", [21.5, 20], [24, 20.5], [26.2, 21.8], [28.2, 23.6], [30, 26])],
    "to another part": [part("b", 33, 24, {pinNets: {1: "B", 2: "C"}}), track("tb", "B", [21.5, 20], [32, 24])]
  };
  // Fingers, by their numbers: {1: [x, y]} are those on the screen.
  const cdp = await page.context().newCDPSession(page);
  const touch = async (type, on = {}) => { await cdp.send("Input.dispatchTouchEvent", {type: "touch" + type, touchPoints: Object.entries(on).map(([id, [x, y]]) => ({id: +id, x, y}))}); await frame(); };
  const camera = () => page.evaluate(() => { const {yaw, pitch, dist, target} = [...Waffle3D.viewers.values()][0].camera(); return [yaw, pitch, dist, ...target]; });
  const path3 = async by => [await at3([20, 20]), await at3([20, 20], [2, 1]), await at3([20, 20], by)], shift = ([x, y], dx, dy) => [x + dx, y + dy];
  const press = async (by = MOVE) => { const [a, b, c] = await path3(by); await touch("Start", {1: a}); await touch("Move", {1: b}); await touch("Move", {1: c}); return c; };
  const inMove = async (items, selected, defs = [BODY]) => { await open(items, selected, defs); await open3D(); await act("view3d-move"); };
  await check("a finger in Move drags a part as the mouse does, and a drop that waits for the router stands", async () => {
    const items = [raised, ...TRACKS.square]; assert.equal(await page.evaluate(() => !!globalThis.WaffleRouter), false, "not loaded yet");
    await inMove(items, []); const view = await camera();
    // The router's scripts wait, in their order, until loadRouter().
    await page.evaluate(() => { const {head} = document, held = []; head.append = s => { if (held.push(s) === 1) globalThis.loadRouter = () => { delete head.append; head.append(...held); }; }; });
    const at = await press(); await touch("End"); assert.ok(await page.evaluate(() => globalThis.loadRouter && !globalThis.WaffleRouter && WaffleNavHost.drag()?.finishing), "the drop waits");
    const near = shift(at, 60, 40); await touch("Start", {2: near}); await touch("Start", {2: near, 3: shift(near, 40, 0)}); await touch("End"); await page.evaluate(() => loadRouter()); await settled(); await frame();
    const byFinger = await state(); assert.deepEqual(await camera(), view, "the camera stays"); assert.equal(byFinger.steps, 1);
    await touch("Start", {4: near}); await touch("Move", {4: shift(near, 30, 10)}); await touch("End"); const moved = await camera(); assert.equal(moved[2], view[2], "no finger is left behind"); assert.notDeepEqual(moved, view);
    await open(items, [], [BODY]); await open3D(); await drag(true, [20, 20], MOVE); const byMouse = await state();
    assert.deepEqual([byFinger.items, byFinger.status, byFinger.selection].map(v => JSON.stringify(v).replace(/"[0-9a-f-]{36}"/g, "0")), [byMouse.items, byMouse.status, byMouse.selection].map(v => JSON.stringify(v).replace(/"[0-9a-f-]{36}"/g, "0")));
  });
  // (Matched tracks have their lengths worked out while the part is held.)
  const MATCHED = {lengthTuning: {version: 1, targets: {}, groups: [{name: "G", members: ["A", "B"], tolerance: .03}]}};
  const held = async () => { await page.waitForFunction(() => WaffleNavHost.drag().preview); assert.deepEqual(await page.evaluate(() => WaffleNavHost.drag().preview.hidden), [], "the tracks stay in sight"); await page.mouse.up(); };
  for (const [name, others, board] of [...Object.entries(TRACKS), ["matched in length", TRACKS.square, MATCHED]]) await check("a standoff drag changes the height alone, tracks " + name, async () => {
    await open([raised, ...others], ["a"], [BODY], false, board); await open3D(); await lift(board && held);
    const s = await state(), rest = list => plain(list).filter(i => i.id !== "a"), a = s.items.find(i => i.id === "a");
    assert.deepEqual(rest(s.items), plain(others)); assert.deepEqual([a.x, a.y, a.angle, a.bodies3d[0].minZ, a.bodies3d[0].maxZ, s.steps], [20, 20, 0, 1, 3, 1]); assert.match(s.status, /^Moved 1 component \(ΔZ \+1\.000 mm\)$/);
    await act("undo"); assert.deepEqual(plain((await state()).items), plain([raised, ...others]));
  });
  await check("a standoff drag let go at the height it began changes nothing", async () => {
    const items = [raised, ...TRACKS.angled]; await open(items, ["a"], [BODY]); await open3D(); await lift(undefined, 0);
    const s = await state(); assert.deepEqual(plain(s.items), plain(items)); assert.equal(s.steps, 0);
  });
  await check("a part turned while it is raised keeps both, in one step", async () => {
    await open([raised], ["a"], [BODY]); await open3D(); await lift(async () => { await key("Space"); await page.mouse.up(); });
    const s = await state(), [a] = s.items; assert.deepEqual([a.x, a.y, a.bodies3d[0].minZ, s.steps], [20, 20, 1, 1]); assert.notEqual(a.angle, 0);
  });

  const copper = [track("t2", "C", [10, 8], [30, 8], [30, 12]), via("v", 50, 10), {id: "p", kind: "polygon", layer: "Top", net: "G", points: [[44, 14], [56, 14], [56, 24], [44, 24]], clearance: .2}];
  for (const id of ["t2", "v", "p", "a"]) await check("in Move mode a press on bare board drags nothing, with " + id + " selected", async () => {
    const items = [raised, ...copper]; await open(items, [id]); await open3D(); await drag(true, [15, 30], [6, 3]);
    const s = await state(); assert.deepEqual(s.items, items); assert.deepEqual([s.steps, s.selection], [0, [id]]);
  });
  await check("a press on a selected part takes the selected copper along, and the view says so", async () => {
    await open([raised, ...copper], ["a", "v"]); await open3D(); let said;
    await drag(true, [20, 20], MOVE, [], async () => { said = await page.evaluate(() => [...Waffle3D.viewers.values()][0].edit().hudText()); await page.mouse.up(); await settled(); });
    const {items} = await state(), at = id => { const i = items.find(i => i.id === id); return [i.x, i.y]; };
    assert.deepEqual([at("a"), at("v")], [[28, 23], [58, 13]]); assert.match(said, /^Move 2 objects:/);
  });

  await check("a part without a 3D model stays on the board in a standoff drag, after it and after undo", async () => {
    await openBoth(["a", "g"]); const start = await drawn(), lifted = {a: up(start.a), g: start.g}; let held;
    await lift(async () => { held = await page.evaluate(() => Object.fromEntries([...Waffle3D.viewers.values()][0].scene().parts.map(i => [i.id, [...i.box].map(v => +v.toFixed(3) + 0)]))); await page.mouse.up(); });
    assert.deepEqual(held, lifted, "while it is held"); assert.deepEqual(await drawn(), lifted, "dropped");
    await act("view-2d"); await open3D(); assert.deepEqual(await drawn(), lifted, "closed and opened");
    await act("undo"); assert.deepEqual(await drawn(), start, "undone");
    await lift(async () => { await key("Escape"); await page.mouse.up(); }); assert.deepEqual(await drawn(), start, "cancelled");
  });
  await check("undo at once after a drop returns the picture too", async () => {
    await openBoth(["a", "g"]); const start = await drawn();
    for (const end of [() => page.evaluate(() => WaffleNavHost.act("undo")), () => key("Escape")]) {
      await drag(true, [20, 20], MOVE, ["Space"], async () => { await page.mouse.up(); await settled(); await end(); });
      if (end.toString().includes("Escape")) await act("undo");
      assert.deepEqual(await drawn(), start);
    }
  });
  await check("Snap face reads the heights of the document after a standoff drag is undone", async () => {
    await openBoth(["a", "g"]); const start = await drawn(); await lift(); await drawn(); await act("undo"); await drawn();
    await turnView(0, 90); await act("view3d-snap-face");
    for (const id of ["a", "g"]) { const b = start[id]; await page.mouse.click(...await pixel([(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, b[5]])); await frame(); }
    const a = (await state()).items.find(i => i.id === "a"); assert.ok(Math.abs(a.bodies3d[0].maxZ - 2 - (start.g[5] - start.a[5])) < 1e-3, JSON.stringify([a.bodies3d[0], start]));
  });

  await check("Snap face takes no face from a picture that is behind the board", async () => {
    await openBoth([]); const {a} = await drawn(); await turnView(0, 90); await act("view3d-snap-face"); const at = await pixel([(a[0] + a[3]) / 2, (a[1] + a[4]) / 2, a[5]]);
    // The edit and the click come in one task, so the view has not drawn the part where it now is.
    await page.evaluate(([x, y]) => {
      const part = WaffleNavHost.doc().items.find(i => i.id === "a"), canvas = [...Waffle3D.viewers.values()][0].canvas;
      WaffleNavHost.edit(() => { part.y += 10; }, "Move", [part]);
      for (const type of ["pointerdown", "pointerup"]) canvas.dispatchEvent(new PointerEvent(type, {bubbles: true, pointerId: 1, pointerType: "mouse", button: 0, buttons: type === "pointerdown" ? 1 : 0, clientX: x, clientY: y}));
    }, at);
    assert.match((await state()).status, /still catching up/); const moved = (await drawn()).a; assert.ok(Math.abs(moved[1] - a[1] + 10) < .01);
    await page.mouse.click(...await pixel([(moved[0] + moved[3]) / 2, (moved[1] + moved[4]) / 2, moved[5]])); assert.match((await state()).status, /^Source face picked on a/);
    await key("Escape"); await key("Escape");
  });
  // The part stays in the hand, as on the 2D board, and lands where the same drag alone puts it.
  for (const keys of [[], ["Space"], ["l"]]) await check("a script's edit during a 3D drag leaves it in the hand, after " + (keys.join() || "a move"), async () => {
    const items = [raised, part("c", 40, 30), track("ta", "A", [8, 20], [19, 20])], landed = [];
    for (const edited of [false, true]) {
      await open(items, ["a"], [BODY]); await page.mouse.move(...await at2([50, 8])); await open3D();
      await drag(true, [20, 20], MOVE, keys, async () => {
        if (edited) await page.evaluate(() => { const c = WaffleNavHost.doc().items.find(i => i.id === "c"); WaffleNavHost.edit(() => { c.value = "X"; }, "Script", [c]); });
        await frame(); assert.equal(await page.evaluate(() => WaffleNavHost.drag()?.id), "3d", "it is held");
        await page.mouse.move(...await at3([20, 20], [10, 4])); await frame(); await page.mouse.up(); await settled();
      });
      const s = await state(); assert.equal(s.steps, edited ? 2 : 1); assert.equal(s.items.find(i => i.id === "c").value === "X", edited);
      const [{def, ...a}] = plain(s.items.filter(i => i.id === "a")); landed.push([a, await drawn()]); // (a flip makes a definition of its own)
    }
    assert.notDeepEqual([landed[0][0].x, landed[0][0].y], [20, 20]); assert.deepEqual(landed[1], landed[0]);
  });
  await check("a 3D drag, a height and a deletion leave the locked parts of the selection where they are", async () => {
    const items = [raised, part("b", 27, 22, {locked: true})], open2 = async () => { await open(items, ["a", "b"], [BODY]); await open3D(); return drawn(); };
    let start = await open2(), held;
    await drag(true, [20, 20], MOVE, [], async () => { held = await drawn(); await page.mouse.up(); });
    assert.notDeepEqual(held.a, start.a); assert.deepEqual(held.b, start.b, "the picture under the pointer");
    start = await open2();
    await lift(async () => { held = await drawn(); await page.mouse.up(); });
    assert.ok(held.a[5] > start.a[5] + .9); assert.deepEqual(held.b, start.b, "the picture under the pointer");
    let now = await drawn(), s = await state();
    assert.ok(now.a[5] > start.a[5] + .9); assert.deepEqual([now.b, s.items[1], s.steps], [start.b, items[1], 1]); assert.equal(s.status, "Moved 1 component (ΔZ +1.000 mm) (1 locked kept)");
    start = await open2();
    await page.locator(".v3d").getByRole("button", {name: "View options"}).click(); await page.getByLabel(/^3D model Z standoff/).fill("1"); await page.getByRole("button", {name: /^Apply Z standoff/}).click(); await frame();
    now = await drawn(); s = await state();
    assert.notDeepEqual(now.a, start.a); assert.deepEqual([now.b, s.items[1], s.steps], [start.b, items[1], 1]); assert.match(s.status, /\(1 locked kept\)$/);
    await open2(); await act("delete"); s = await state();
    assert.deepEqual([s.items, s.steps, s.status], [[items[1]], 1, "1 object deleted (1 locked kept)"]);
  });
  // After a snap of the height alone: the picture shows it, and orbit and Undo work.
  const stands = async (id, before) => {
    const box = (await drawn())[id], body = (await state()).items.find(i => i.id === id).bodies3d[0]; assert.ok(Math.abs(box[5] - box[2] - (body.maxZ - body.minZ)) < 2e-3 && Math.abs(box[5] - before[5]) > .01, "drawn at its new height");
    assert.equal(await page.evaluate(() => [...Waffle3D.viewers.values()][0].edit().isDragging()), false, "nothing is held");
    const view = await camera(), bare = await at3([15, 32]); await page.mouse.move(...bare); await page.mouse.down({button: "middle"}); await page.mouse.move(...shift(bare, 30, 10), {steps: 3}); await page.mouse.up({button: "middle"}); assert.notDeepEqual(await camera(), view);
    await act("undo"); await settled(); assert.deepEqual((await drawn())[id], before, "and undo is drawn");
  };
  await check("Enter in a field of View options does what its button does", async () => {
    await openBoth(["a"]); const {a} = await drawn(), field = name => page.getByLabel(name), enter = async (name, value) => { if (value != null) await field(name).fill(value); await field(name).press("Enter"); await page.evaluate(() => WaffleLazy.need(["WaffleNumericFields"])); await page.waitForTimeout(100); };
    await page.locator(".v3d").getByRole("button", {name: "View options"}).click();
    await enter(/^3D model Z standoff/, "1"); let s = await state(); assert.deepEqual([s.items[0].bodies3d[0].minZ, s.steps], [1, 1]); assert.match(s.status, /^Set 3D standoff to 1/); assert.deepEqual((await drawn()).a, up(a));
    await enter(/^3D model Z standoff/); assert.equal((await state()).steps, 1, "the height it has is no change");
    await enter(/^Custom rotation angle/, "33"); s = await state(); assert.deepEqual([s.items[0].angle, s.steps], [33, 2]);
    await enter(/^Custom rotation angle/); s = await state(); assert.deepEqual([s.items[0].angle, s.steps], [66, 3], "as it stands, too");
    await enter(/^Face snap clearance gap/, "0.4"); assert.equal((await state()).steps, 3); await key("Escape");
    await turnView(0, 90); await act("view3d-snap-face"); const start = await drawn();
    for (const id of ["a", "g"]) { const b = start[id]; await page.mouse.click(...await pixel([(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, b[5]])); await frame(); }
    s = await state(); assert.ok(Math.abs(s.items[0].bodies3d[0].minZ - 1 - (start.g[5] - start.a[5]) - .4) < 2e-3, "the gap is used: " + s.status);
    await stands("a", start.a);
  });

  await check("a finger off the parts moves the camera in Move, and a still one takes the part it is on", async () => {
    await inMove([raised, boxed], [], [BODY, PLAIN]); const view = await camera(), bare = await at3([15, 32]);
    await touch("Start", {1: bare}); await touch("Move", {1: shift(bare, 40, 10)}); await touch("End"); assert.notDeepEqual(await camera(), view);
    await touch("Start", {1: await at3([40, 20])}); await touch("End"); const s = await state(); assert.deepEqual([s.selection, s.steps, s.items], [["g"], 0, [raised, boxed]]);
  });
  const ENDS = {
    "a second finger": async at => { const other = shift(at, 80, 0), view = await camera(); await touch("Start", {1: at, 2: other}); await touch("Move", {1: at, 2: shift(other, 60, 0)}); const now = await camera(); assert.ok(now[2] < view[2], "the pinch zooms"); await touch("End"); },
    "Escape": async at => { const view = await camera(); await key("Escape"); await touch("Move", {1: shift(at, 30, 10)}); assert.deepEqual(await camera(), view, "the finger that is still down does nothing"); await touch("End"); },
    "a cancelled touch": () => touch("Cancel"),
    "a lost capture": async () => { await page.evaluate(() => { const c = [...Waffle3D.viewers.values()][0].canvas; for (let id = 1; id < 100; id++) if (c.hasPointerCapture(id)) c.releasePointerCapture(id); }); await frame(); await touch("End"); },
    "the window losing focus": async () => { await page.evaluate(() => dispatchEvent(new Event("blur"))); await touch("End"); }
  };
  for (const [name, end] of Object.entries(ENDS)) await check("a finger's drag ended by " + name + " records nothing", async () => {
    const items = [raised, ...TRACKS.square]; await inMove(items, ["a"]); const start = await drawn();
    const at = await press(); assert.equal(await page.evaluate(() => [...Waffle3D.viewers.values()][0].edit().isDragging()), true); await end(at); await settled();
    const s = await state(); assert.deepEqual([s.items, s.steps], [items, 0]); assert.deepEqual(await drawn(), start);
    if (name === "Escape") return; await turnView(-90, 40); await press(); await touch("End"); await settled(); assert.equal((await state()).steps, 1, "the next one works");
  });
  await check("a pinch that starts on a part leaves the selection alone", async () => {
    await inMove([raised, boxed], ["g"], [BODY, PLAIN]); const at = await at3([20, 20]);
    await touch("Start", {1: at}); await touch("Start", {1: at, 2: shift(at, 80, 0)}); await touch("End"); const s = await state(); assert.deepEqual([s.selection, s.steps], [["g"], 0]);
  });
  await check("a locked part refuses a finger too", async () => {
    await inMove([{...raised, locked: true}], ["a"]); const view = await camera(); await press(); await touch("End"); const s = await state(); assert.match(s.status, /^a is locked/); assert.deepEqual([s.steps, await camera()], [0, view]);
  });
  await check("a tap picks a face in Snap face; a moving finger and a pinch move the camera", async () => {
    await openBoth([]); const start = await drawn(), top = b => pixel([(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, b[5]]), step = () => page.evaluate(() => document.querySelector("#status").textContent);
    await turnView(0, 90); await act("view3d-snap-face"); let at = await top(start.a), view = await camera();
    await touch("Start", {1: at}); await touch("Move", {1: shift(at, 20, 10)}); await touch("End"); assert.notDeepEqual(await camera(), view); assert.match(await step(), /\(1\/2\)/, "a moving finger picks nothing");
    at = await top(start.a); await touch("Start", {1: at}); await touch("Start", {1: at, 2: shift(at, 60, 0)}); await touch("End"); assert.match(await step(), /\(1\/2\)/, "nor does a pinch");
    for (const id of ["a", "g"]) { await touch("Start", {1: await top(start[id])}); if (id === "a") assert.match(await step(), /\(1\/2\)/, "not before it is lifted"); await touch("End"); if (id === "a") assert.match(await step(), /^Source face picked on a/); }
    const s = await state(), a = s.items.find(i => i.id === "a"); assert.equal(s.steps, 1); assert.ok(Math.abs(a.bodies3d[0].maxZ - 2 - (start.g[5] - start.a[5])) < 1e-3);
    await stands("a", start.a);
  });
  await check("a locked part refuses a standoff and Snap face, and says so", async () => {
    await open([{...raised, locked: true}, boxed], ["a"], [BODY, PLAIN]); await open3D(); const start = await drawn();
    await page.locator(".v3d").getByRole("button", {name: "View options"}).click(); await page.getByLabel(/^3D model Z standoff/).fill("1"); await page.getByRole("button", {name: /^Apply Z standoff/}).click(); assert.match((await state()).status, /^a is locked/); await key("Escape");
    await page.evaluate(() => WaffleNavHost.info("Ready")); await turnView(0, 90); await act("view3d-snap-face");
    for (const id of ["a", "g"]) { const b = start[id]; await page.mouse.click(...await pixel([(b[0] + b[3]) / 2, (b[1] + b[4]) / 2, b[5]])); await frame(); }
    const s = await state(); assert.match(s.status, /^a is locked/); assert.equal(s.steps, 0); assert.deepEqual(await drawn(), start);
  });

  // One attached STEP model over pad 1 alone, on a part drawn for the top, and for the bottom as KiCad reads one.
  for (const side of ["Top", "Bottom"]) for (const angle of [0, 90, 33]) await check("a flipped part keeps its attached model over its pad, drawn for the " + side + ", at " + angle + "°", async () => {
    const pads = DEF.footprint.pads.map(p => ({...p, layer: side})), def = {...DEF, footprint: {...DEF.footprint, pads, model3d: {file: "m.step", offset: [0, 0, 0], rotation: [0, 0, 0], stepText: await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleSTEP"]);
      const doc = {id: "s", kind: "pcb", name: "m", grid: 1, outline: [[0, 0], [1, 0], [1, 1]], items: [], notes: []}, m = WaffleSTEP.model({name: "m", documents: [doc], library: []}, "s", {components: false}), P = [[-1.4, -.5], [-.6, -.5], [-.6, .5], [-1.4, .5]];
      m.board.bodies = [{name: "S", prism: {loops: [P.map((a, k) => ({a, b: P[(k + 1) % 4]}))], z0: 0, z1: 1}}]; m.parts = []; m.layers = []; return WaffleSTEP.step(m, {deterministic: true});
    })}}};
    const off = async () => { const {a} = await drawn(), pad = await page.evaluate(() => { const i = WaffleNavHost.doc().items[0]; return Waffle.pins(i, WaffleNavHost.defs().get(i.def), "pcb")[0].at; }); return Math.hypot((a[0] + a[3]) / 2 - pad[0], -(a[1] + a[4]) / 2 - pad[1]); };
    const pad = [20 - Math.cos(angle * Math.PI / 180), 20 - Math.sin(angle * Math.PI / 180)];
    for (const flip of [null, () => act("flip-side"), () => drag(true, pad, MOVE, ["l"])]) {
      await open([part("a", 20, 20, {angle, layer: side})], ["a"], [def]); await open3D(); if (side === "Bottom") await turnView(90, -90); await flip?.();
      const s = await state(); assert.equal((s.items[0].layer || "Top") === side, !flip, s.status); assert.ok(await off() < .02, String(flip) + " " + await off());
    }
  });

  // The exports and the flips of this board are in tests/formats/mirrored-part-exports.cjs.
  await check("a board saved by 0.8.7: models nobody placed are put right, the others stay, and an edit of a track is only that", async () => {
    const dir = path.join(__dirname, "../fixtures/format-2/flipped-models"), files = new Map(fs.readdirSync(dir, {recursive: true}).filter(p => fs.statSync(path.join(dir, p)).isFile()).map(p => [p, new Uint8Array(fs.readFileSync(path.join(dir, p)))])), read = p => files.get(p);
    files.set(WaffleImportSidecars.IGNORE, new TextEncoder().encode(WaffleImportSidecars.ignoreText));
    const {name, bytes} = await WaffleProjectArchive.archive({...await WaffleProjectArchive.verifyClosure({manifestPath: "Flipped Models.waffle", read}), read});
    const board = JSON.parse(new TextDecoder().decode(read("Board layout.wpcb")).split("\n")[0]).id;
    const boxes = async () => Object.fromEntries(await page.evaluate(() => [...Waffle3D.viewers.values()][0].scene().parts.map(i => [i.ref, [...i.box].map(v => +v.toFixed(2) + 0)])));
    const show = async file => {
      await page.evaluate(() => { globalThis.Waffle3D?.close(); globalThis.__old = WaffleNavHost.project(); });
      await openProjectZIP(page, file); await page.waitForFunction(() => WaffleNavHost.project() !== globalThis.__old);
      await page.evaluate(id => WaffleNavHost.selectDocument(id), board); await page.waitForFunction(id => WaffleNavHost.doc()?.id === id, board); await open3D(); await drawn(); return boxes();
    };
    const rest = () => page.evaluate(() => JSON.stringify(WaffleNavHost.project(), (k, v) => k === "width" && v === .3 ? .25 : v));
    const want = {top: [10.6, 11.4], flipped: [22.27, 23.46], twice: [30.6, 31.4], hand: [42.6, 43.4], raised: [52.6, 53.4], snapped: [38.4, 39.4], wall: [40.6, 41.4], "lib-top": [12.6, 13.4], "lib-flipped": [22.6, 23.4]};
    const across = b => Object.fromEntries(Object.keys(want).map(k => [k, [b[k][0], b[k][3]]]));
    const first = await show({name, mimeType: "application/zip", buffer: Buffer.from(bytes)}); assert.deepEqual(across(first), want);
    const was = await rest();
    await page.evaluate(() => { const t = WaffleNavHost.doc().items.find(i => i.kind === "track"); WaffleNavHost.edit(() => { t.width = .3; }, "Track width", [t]); }); await drawn();
    assert.equal((await state()).steps, 1); assert.equal(await rest(), was, "only the track"); assert.deepEqual(await boxes(), first);
    for (const a of ["bom", "connectivity"]) { await act(a); await frame(); assert.equal((await state()).steps, 1, a); await key("Escape"); }
    await act("undo"); await drawn(); assert.equal((await state()).steps, 0); assert.equal(await rest(), was); assert.deepEqual(await boxes(), first);
    await act("redo"); assert.deepEqual(await show(await saveProjectZIP(page)), first, "saved and opened again");
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().items.find(i => i.kind === "track").width), .3);
  });

  for (const [whose, own] of [["its footprint's", {}], ["its own", {bodies3d: BODY.footprint.bodies3d}]]) for (const angle of [0, 30]) await check("a flipped part keeps " + whose + " body over its pads, at " + angle + "°", async () => {
    const item = part("a", 20, 20, {angle, ...own}), defs = [own.bodies3d ? DEF : BODY];
    const middle = async () => { const {a} = await drawn(), pads = await page.evaluate(() => { const i = WaffleNavHost.doc().items[0]; return Waffle.pins(i, WaffleNavHost.defs().get(i.def), "pcb").map(p => p.at); }); return [(a[0] + a[3]) / 2 - (pads[0][0] + pads[1][0]) / 2, -(a[1] + a[4]) / 2 - (pads[0][1] + pads[1][1]) / 2, a[5]].map(v => +v.toFixed(2) + 0); };
    await open([item], ["a"], defs); await open3D(); const [x, y] = await middle(); assert.ok(Math.abs(x) < .02 && Math.abs(y) < .02, "the fixture's body is over its pads");
    for (const flip of [() => act("flip-side"), () => drag(true, [20, 20], MOVE, ["l"])]) {
      await open([item], ["a"], defs); await open3D(); await flip(); const [x, y, top] = await middle();
      assert.ok(Math.abs(x) < .02 && Math.abs(y) < .02 && top <= .05, [x, y, top].join());
    }
  });

  // ---- what is under way when the view opens, and commands while a drag is held
  const click = async p => { const q = await at2(p); await page.mouse.move(...q); await frame(); await page.mouse.click(...q); await frame(); };
  const CORNERS = [[11, 30], [20, 30], [20, 36], [11, 36]], PADS = [[19, 20], [19, 26], [10, 26]];
  // name: [the command, its clicks, what is added, what the status says]
  for (const [name, [command, points, kind, says]] of Object.entries({
    "a route": ["route", PADS, "track", /^Track placed/], "a line": ["pcb-line", CORNERS.slice(0, 3), "graphic", /^Line placed/], "a region": ["pcb-region", CORNERS, "polygon", /^Region placed/],
    "a pour outline": ["polygon-pour", CORNERS, "polygon", /^Polygon pour placed/], "nothing laid": ["via", [], null, /^3D layout mode/]
  })) await check("opening 3D keeps the laid work: " + name, async () => {
    await page.evaluate(() => WaffleLazy.need(["WaffleRouter", "WafflePolygonPour"]));
    await open([raised], [], [BODY]); await act(command); await page.waitForFunction(() => WaffleNavHost.tool() !== "select");
    for (const p of points) await click(p);
    assert.equal((await state()).steps, 0, "still under way"); await open3D();
    const s = await state(), added = s.items.filter(i => i.id !== "a"); assert.equal(s.tool, "select"); assert.match(s.status, says);
    if (kind) { assert.ok(added.length && added.every(i => i.kind !== "part"), JSON.stringify(added)); assert.equal(s.steps, 1); await act("undo"); }
    assert.deepEqual(plain((await state()).items), plain([raised]));
  });
  await check("opening 3D puts a held object back", async () => {
    await open([raised], ["a"], [BODY]); await act("move-object"); await click([20, 20]); await page.mouse.move(...await at2([30, 28])); await frame(); await open3D();
    const s = await state(); assert.deepEqual([s.items, s.steps, s.tool], [[raised], 0, "select"]);
  });
  const HELD = [raised, part("b", 30, 20), part("c", 40, 30), track("ta", "A", [8, 20], [19, 20]), track("tb", "B", [21.5, 20], [25, 21], [29, 20])];
  const COMMANDS = {Delete: () => key("Delete"), Cut: () => key(process.platform === "darwin" ? "Meta+x" : "Control+x"), Lock: () => act("lock"), "Align left": () => act("align-left"), Union: () => act("union-create")};
  for (const [name, run] of Object.entries(COMMANDS)) await check(name + " during a drag acts on the board as it stood", async () => {
    const same = items => plain(items).map(({unionId, ...i}) => ({...i, ...(unionId && {union: true})}));
    await open(HELD, ["a", "b"], [BODY]); await run(); const want = await state(); assert.equal(want.steps, 1); assert.notDeepEqual(same(want.items), same(HELD));
    for (const in3D of [false, true]) {
      await open(HELD, ["a", "b"], [BODY]); if (in3D) await open3D();
      await drag(in3D, [20, 20], MOVE, [], async () => { await run(); await page.mouse.up(); await settled(); });
      const s = await state(), where = in3D ? "3D" : "2D"; assert.deepEqual(same(s.items), same(want.items), where); assert.equal(s.steps, 1, where); assert.match(s.status, /^Move cancelled\./, where);
      if (in3D) { const boxes = await drawn(), parts = s.items.filter(i => i.kind === "part"); assert.deepEqual(Object.keys(boxes).sort(), parts.map(i => i.id).sort()); for (const i of parts) assert.ok(Math.abs((boxes[i.id][0] + boxes[i.id][3]) / 2 - i.x - .25) < .01 && Math.abs((boxes[i.id][1] + boxes[i.id][4]) / 2 + i.y) < .01, i.id + " is drawn where it is"); }
      await act("undo"); assert.deepEqual(plain((await state()).items), plain(HELD), where + ": one undo");
    }
  });

  await check("Clear DRC markers while a net is checked ends the check quietly", async () => {
    await page.evaluate(() => WaffleLazy.need(["WafflePolygonPour", "WaffleDRCView", "WaffleRules"]));
    await open([raised, track("ta", "A", [8, 20], [19, 20]), copper[2]], ["ta"]); await page.evaluate(() => { WaffleNavHost.act("drc-check-net"); WaffleNavHost.act("drc-clear"); });
    await page.waitForTimeout(600); assert.deepEqual(errors, []);
  });
}

// A change to several objects is one change: one undo step, one announcement, one DRC pass (even when the
// pours it moved are published), and one undo brings everything back.
async function oneChange({page, frame, key, act, state, open, open3D, drag, turnView, pixel, lift, check, loosePads}) {
  const items = [part("a", 20, 20), part("b", 32, 28, {pinNets: {2: "B"}}), track("tb", "B", [21.5, 20], [26, 20], [26, 24], [33.5, 24], [33.5, 28]), track("ta", "A", [8, 20], [19, 20]), via("v", 24, 27)];
  const pour = {id: "p", kind: "polygon", layer: "Top", net: "GND", points: [[2, 2], [58, 2], [58, 38], [2, 38]], clearance: .2};
  await page.evaluate(() => WaffleLazy.need(["WafflePolygonPour", "WaffleDRCView", "WaffleRules", "WaffleRouter"]));
  await page.evaluate(() => { globalThis.__events = []; WaffleNavHost.on("change", d => __events.push(d?.source || "edit")); });
  const quiet = async () => { let last = "", same = 0; for (let k = 0; k < 150 && same < 6; k++) { await page.waitForTimeout(100); const s = await page.evaluate(() => JSON.stringify([__work.runs, __events]) + WaffleFollow.running()); same = s === last ? same + 1 : 0; last = s; } };
  const reset = () => page.evaluate(() => { __work.runs.length = 0; __events = []; });
  const board = () => page.evaluate(() => JSON.parse(JSON.stringify({items: WaffleNavHost.doc().items.map(({pouredAt, copperBasis, ...i}) => i), models: WaffleNavHost.doc().bodyModels, library: WaffleNavHost.project().library})));
  // Puts a's right-hand face level with b's, by clicking the two.
  const snap = async () => {
    await act("view3d-snap-face"); await key("Tab"); await key("Tab");
    for (const id of ["a", "b"]) {
      const face = await page.evaluate(id => WaffleView3DEdit.extractPlanarFaces([...Waffle3D.viewers.values()][0].scene().parts.find(i => i.id === id)).find(f => f.normal[0] > .99).centroid, id);
      let at;
      for (const yaw of [0, 180, 90, 270]) { await turnView(yaw, 25); at = await pixel(face); if (await page.evaluate(([at, id, x]) => { const v = [...Waffle3D.viewers.values()][0], r = v.canvas.getBoundingClientRect(), h = v.pickAt(at[0] - r.left, at[1] - r.top, false); return h.inst?.id === id && Math.abs(h.point[0] - x) < .01; }, [at, id, face[0]])) break; at = null; }
      assert.ok(at, "the face of " + id + " can be clicked"); await page.mouse.click(...at); await frame();
    }
  };
  const all = ["a", "b", "v"], nudge = () => page.evaluate(() => { const c = WaffleKeymap.command("nudge-right"); WaffleNavHost.executeKey(c.action, c.param); });
  const CASES = {
    "drag": [true, () => drag(true, [20, 20], MOVE)], "drag and Space": [true, () => drag(true, [20, 20], MOVE, ["Space"])], "drag and L": [true, () => drag(true, [20, 20], MOVE, ["l"])],
    "rotate": [true, () => act("rotate-cw")], "flip": [true, () => act("flip-side")], "standoff": [true, () => lift()], "snap face": [true, snap], "nudge in 2D": [false, nudge], "nudge in 3D": [true, nudge, true]
  };
  let published = 0;
  // (The last round has b locked: the rest is one change all the same.)
  for (const [poured, locked] of [[false], [true], [true, true]]) for (const [name, [in3D, run, refused]] of Object.entries(CASES)) await check(name + " is one change" + (poured ? ", with a pour" : "") + (locked ? " and a locked part" : ""), async () => {
    if (locked && (refused || name === "snap face")) return;
    const here = items.map(i => locked && i.id === "b" ? {...i, locked} : i);
    await open(poured ? [...here, pour] : here, all, [BODY]);
    await page.evaluate(() => WaffleDRCView.run({})); if (poured) await act("repour"); if (in3D) await open3D(); await quiet();
    const before = await board(), steps = (await state()).steps; await reset();
    await run(); await page.waitForFunction(() => !WaffleNavHost.drag()); await quiet();
    const after = await state(), {runs, events} = await page.evaluate(() => ({runs: __work.runs.reduce((n, id) => ({...n, [id]: (n[id] || 0) + 1}), {}), events: __events})), pours = events.filter(e => e === "pours").length, said = JSON.stringify({events, runs, status: after.status});
    if (refused) { assert.deepEqual(await board(), before); assert.deepEqual([after.steps - steps, events, runs.drc || 0], [0, [], 0], said); assert.equal(after.status, ONLY_2D); return; }
    assert.equal(after.steps - steps, 1, "one undo step " + said); assert.equal(events.length - pours, 1, "one announcement " + said);
    assert.ok(pours <= (poured ? 1 : 0), "at most one pour publish " + said); assert.equal(runs.drc, 1, "one DRC pass for what changed " + said); published += pours;
    const now = await board(), moved = now.items.filter(i => JSON.stringify(i) !== JSON.stringify(before.items.find(k => k.id === i.id))).map(i => i.id);
    if (name === "standoff") { assert.deepEqual(moved.sort(), locked ? ["a"] : ["a", "b"], "a standoff leaves the tracks alone"); assert.match(after.status, locked ? /Moved 1 component \(ΔZ \+1\.000 mm\)/ : /Moved 2 components \(ΔZ \+1\.000 mm\)/); }
    if (locked) { assert.ok(!moved.includes("b"), "b stays"); assert.match(after.status, /\(1 locked kept\)/); }
    if (name === "snap face") { const at = id => now.items.find(i => i.id === id); assert.equal(at("a").x, at("b").x, said); assert.equal(at("a").y, 20); assert.deepEqual(await loosePads(), [], "the tracks follow"); assert.match(after.status, /Aligned a .* · Re-routed/); }
    if (/^drag/.test(name) && !/L/.test(name)) assert.deepEqual(await loosePads(), []);
    await act("undo"); await quiet(); assert.deepEqual((await board()).items, before.items, "one undo restores the board"); assert.deepEqual(await board(), before, "and the rest");
  });
  assert.ok(published > 0, "a pour was published, so the count means something");
}

module.exports = async function run(browser) {
  const halves = {"--view3d-table": ["always", sameAs2D], "--view3d-drawn": ["always", asDrawn], "--view3d-one-change": ["never", oneChange, watch]};
  const only = Object.keys(halves).filter(flag => process.argv.includes(flag));
  for (const [flag, [efficiency, body, init]] of Object.entries(halves)) if (!only.length || only.includes(flag)) await session(browser, efficiency, body, init);
  console.log("ok 3D editing: " + Object.keys(BOARDS).length + " boards × " + Object.keys(EDITS).length + " edits in 2D and 3D, refusals, the command sweep, selection, hints, turned views, what is held and drawn, one change per edit");
};

if (require.main === module)
  require("../support/standalone-chromium.cjs")(() => process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"},
    module.exports, error => { console.error(error); process.exitCode = 1; });
