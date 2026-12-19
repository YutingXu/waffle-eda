"use strict";
// Live operations (editor.js liveTools): each way of leaving one, general commands under one, undo and Escape
// during a drag, and typed coordinates. Real key presses and pointer input on the shipped page.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const PADS = [1, 2, 3, 4, 5, 6].map((n, k) => ({number:String(n), name:String(n), x:0, y:k * 1.27, w:.6, h:.6, shape:"rect", layer:"Top"}));
const DEF = {id:"c1", name:"CONN", category:"J", prefix:"J", value:"C", symbol:{pins:PADS.map((p, k) => ({number:p.number, name:p.name, x:-5.08, y:k * 2.54})), shapes:[]},
  footprint:{pads:PADS, shapes:[]}};
const pinNets = {1:"A", 2:"USB_P", 3:"USB_N", 4:"D0", 5:"D1", 6:"D2"};
const part = (id, ref, x, y, nets = pinNets) => ({id, kind:"part", def:"c1", ref, value:"C", x, y, angle:0, layer:"Top", pinNets:{...nets}});
const track = (id, net, points) => ({id, kind:"track", points, width:.2, layer:"Top", net});
const VIA = {id:"v", kind:"via", x:50, y:30, diameter:1, drill:.5, layer:"Multi", net:"GND"};
const BOARD = [part("j1", "J1", 10, 10), part("j2", "J2", 45, 10), ...[3, 4, 5].map((k, n) => track("s" + n, "D" + n, [[10, 10 + k * 1.27], [12, 10 + k * 1.27]]))];

module.exports = async function liveTools(browser) {
  const page = await browser.newPage({viewport:{width:1440, height:900}, reducedMotion:"reduce"});
  const errors = [], failures = []; let checks = 0;
  page.on("pageerror", e => errors.push(e.message));
  const only = process.env.LIVE_TOOLS_ONLY && new RegExp(process.env.LIVE_TOOLS_ONLY);
  const check = async (name, run) => {
    if (only && !only.test(name)) return;
    checks++;
    try { await run(); assert.deepEqual(errors.splice(0), [], "page errors"); }
    catch (e) { failures.push(name + ": " + e.message.split("\n").filter(Boolean).slice(0, 8).join(" ")); }
  };
  const wait = ms => page.waitForTimeout(ms);
  const act = async (a, ms = 100) => { await page.evaluate(a => { WaffleNavHost.act(a); }, a); await wait(ms); };
  const key = async (k, ms = 80) => { await page.keyboard.press(k); await wait(ms); };
  const undo = () => key("ControlOrMeta+z");
  const status = () => page.evaluate(() => document.querySelector("#status").textContent);
  const tool = () => page.evaluate(() => WaffleNavHost.tool());
  const at = p => page.evaluate(p => { const h = WaffleNavHost, b = h.canvas().getBoundingClientRect(), s = h.view().worldToScreen(p); return [b.left + s[0], b.top + s[1]]; }, p);
  const move = async p => { await page.mouse.move(...await at(p), {steps:2}); await wait(30); };
  const click = async (p, o = {}) => { await move(p); await page.mouse.down(o); await page.mouse.up(o); await wait(50); };
  // What the first documents hold: the board's and the sheet's items, and the board's own shape, cutouts and rooms.
  const held = () => page.evaluate(() => JSON.stringify(WaffleNavHost.project().documents.map(d => [d.items, d.outline, d.boardShape?.cutouts?.length || 0, d.rooms?.length || 0, d.drawing?.lines || 0])));
  const size = () => page.evaluate(() => WaffleNavHost.project().documents.reduce((n, d) => n + d.items.length + (d.boardShape?.cutouts?.length || 0) + (d.rooms?.length || 0) + (d.drawing?.lines?.length || 0), 0));
  const steps = () => page.evaluate(() => WaffleNavHost.undoSteps().history.length);
  const point = id => page.evaluate(id => { const i = WaffleNavHost.doc().items.find(i => i.id === id); return JSON.stringify(i.points || [i.x, i.y]); }, id);
  const live = () => page.evaluate(() => !!WaffleNavHost.editInProgress());
  async function setup(items, select = [], kind = "pcb") {
    await page.evaluate(async a => {
      const h = WaffleNavHost, p = Waffle.project("Live", [a.DEF]), d = p.documents.find(d => d.kind === a.kind);
      const board = p.documents.find(d => d.kind === "pcb");
      board.outline = [[0, 0], [60, 0], [60, 40], [0, 40]]; board.grid = .5;
      d.items = a.items;
      await h.replaceProject(p, {force:true, copy:true});
      h.selectDocument(p.documents.find(d => d.kind === a.kind).id);
      h.setLayer("Top"); h.act("select");
      if (a.kind === "pcb") h.view().fit(h.doc(), h.defs(), "board"); else h.view().restoreCamera({...h.view().camera(), cx:15, cy:15, scale:14});
      h.redraw();
    }, {items, kind, DEF});
    for (let k = 0; k < 20; k++) {
      await page.evaluate(ids => WaffleNavHost.select(ids, ids[0]), select); await wait(40);
      if (await page.evaluate(() => WaffleNavHost.selection().length) === select.length && k) break;
    }
    await page.evaluate(() => WaffleNavHost.canvas().focus());
  }
  const route = (action, y, select = []) => async laid => {
    await setup(BOARD, select); await act(action, 150);
    if (action === "route-bus") await page.waitForFunction(() => !!WaffleNavHost.routeSessionNow());
    else await click([10, y]);
    if (laid) { await click([20, y]); await click([24, y + 6]); }
    await move([30, y + 6]);
    assert.ok(await live(), "the operation is live");
  };
  const draw = (action, points, items = [VIA]) => async laid => {
    await setup(items); await act(action, 150);
    if (laid) for (const p of points) await click(p);
    await move([25, 25]);
  };
  const L2 = [[5, 20], [15, 20]], L3 = [...L2, [15, 30]];
  const POUR = {id:"p", kind:"polygon", layer:"Top", net:"GND", points:[[3, 15], [20, 15], [20, 35], [3, 35]], closed:true, clearance:.2};

  await page.addInitScript(() => localStorage.setItem("atrium.prefs", JSON.stringify({format:"atrium-prefs", version:1, values:{"general.startPage":"never", "routing.suggest":false}})));
  await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
  await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
  await page.evaluate(() => WaffleLazy.need(["WafflePolygonPour", "WafflePCBDraw", "WafflePCBEdit", "WaffleRouter", "WaffleLength", "WaffleMultiRoute", "WaffleAltiumKeys",
    "WaffleKeymapPresets", "WaffleDrawing", "WaffleRooms", "WafflePastePlan", "Waffle3D"].filter(n => WaffleLazy.modules().includes(n))).then(() => WaffleLazy.need("WaffleCommandBar")));

  // ------------------------------------------------------------ a live operation, and each way of leaving it
  // start(laid), kept: how many objects leaving adds, says: the message when something was laid.
  const OPS = {
    single:{start:route("route", 10), kept:1, says:/Track placed/},
    pair:{start:route("route-diffpair", 11.27), kept:2, says:/Differential pair placed/},
    bus:{start:route("route-bus", 15.08, ["s0", "s1", "s2"]), kept:3, says:/Bus placed: 3 nets/},
    wire:{start:async laid => { await setup([part("j1", "J1", 20, 10)], [], "schematic"); await act("route"); await click([14.92, 10]); if (laid) { await click([5, 10]); await click([5, 20]); } await move([0, 20]); }, kept:1, says:/Wire placed/},
    "schematic line":{start:async laid => { await setup([], [], "schematic"); await act("sch-line", 200); if (laid) { await click([5, 10]); await click([15, 10]); } await move([15, 20]); }, kept:1, says:/Placed/},
    line:{start:draw("pcb-line", L2), kept:1, says:/Line placed/i},
    region:{start:draw("pcb-region", L3), kept:1, says:/Region placed on/},
    "keepout region":{start:draw("pcb-keepout-region", L3), kept:1, says:/Keepout region placed/i},
    "pour cutout":{start:draw("pcb-pour-cutout", L3), kept:1, says:/Polygon pour cutout placed/},
    "board cutout":{start:draw("board-cutout-poly", L3), kept:1, says:/Board cutout placed/},
    room:{start:draw("room-poly", L3), kept:1, says:/^Room placed with 0 components/},
    pour:{start:draw("pcb-polygon", L3), kept:1, says:/Polygon pour placed on .* net GND/, dialog:true},
    fill:{start:draw("pcb-fill", [[5, 20]]), kept:0, says:/unfinished shape was discarded|Cancelled/},
    "crossed region":{start:draw("pcb-region", [[5, 20], [15, 30], [15, 20], [5, 30]]), kept:0, says:/outline crosses itself/, stays:true},
    arc:{start:draw("pcb-arc-center", L2), kept:0, says:/unfinished shape was discarded|Cancelled/},
    slice:{start:draw("polygon-slice", [[1, 25], [25, 25]], [POUR]), kept:0, says:/unfinished shape was discarded|Cancelled/, rightClick:1}
  };
  const other = name => page.evaluate(() => { const h = WaffleNavHost; h.selectDocument(h.project().documents.find(d => d.id !== h.doc().id).id); });
  const EXITS = {
    Escape:() => key("Escape", 150),
    "right-click":() => click([25, 5], {button:"right"}),
    Select:() => act("select"),
    Pan:() => key("h"),
    "another tool":() => act("measure"),
    Done:() => page.evaluate(() => WaffleCommandBar.run("done")),
    "document switch":other,
    DRC:() => act("drc", 400)
  };
  const stage = new Set(["Escape", "right-click"]);
  for (const [op, o] of Object.entries(OPS)) for (const [exit, leave] of Object.entries(EXITS)) for (const laid of [true, false]) {
    if (exit === "Pan" && (op === "wire" || op === "schematic line")) continue;
    await check(op + " > " + exit + (laid ? ", laid" : ", nothing laid"), async () => {
      await o.start(laid);
      const before = await held(), n = await size(), depth = await steps(); let kept = laid ? o.kept : 0;
      await leave(); await wait(60);
      const said = await status(), stays = stage.has(exit);
      if (laid && o.dialog && stays) {                 // on the canvas the pour still asks for its properties
        assert.ok(await page.getByRole("dialog", {name:/polygon pour/i}).count() || await page.locator("dialog[open]").count(), "the pour asks for its properties");
        await key("Escape", 150); kept = 0;
      } else if (laid && o.rightClick && exit === "right-click") kept = o.rightClick;
      else if (laid && !(o.stays && stays) && exit !== "DRC") assert.match(said, o.says);
      else if (!laid) assert.doesNotMatch(said, /placed(?! path)/i);
      assert.equal(await size() - n, kept, "objects added; status " + JSON.stringify(said));
      assert.equal(await steps() - depth, kept ? 1 : 0, "undo steps");
      if (!stays) assert.equal(await live(), false, "nothing is left under way");
      if (kept && exit !== "document switch") {
        await page.evaluate(() => { WaffleNavHost.setTool("select"); WaffleNavHost.canvas().focus(); });
        await undo(); assert.equal(await held(), before, "one undo takes it back");
      }
    });
  }

  // ------------------------------------------------------------ undo: one step of the operation, then the document
  for (const [op, o, laid] of [["single", OPS.single, 2], ["pair", OPS.pair, 2], ["bus", OPS.bus, 2], ["wire", OPS.wire, 3], ["schematic line", OPS["schematic line"], 2], ["region", OPS.region, 3], ["fill", OPS.fill, 1], ["arc", OPS.arc, 2]])
    await check(op + ": undo steps back, then reaches the document", async () => {
      await o.start(true);
      await page.evaluate(() => { const h = WaffleNavHost; h.undoSteps(); });
      const before = await held(), depth = await steps();
      let k = 0; for (; k < 8 && await live(); k++) { await undo(); assert.equal(await held(), before, "the document is as it was"); }
      assert.ok(k >= laid && k <= laid + 1, k + " undos ended it, laid " + laid);
      assert.equal(await steps(), depth, "the history is as it was");
    });
  await check("undo after the last step of a drawing reaches the earlier edit", async () => {
    await setup([VIA]); const start = await held();
    await act("pcb-line", 120); for (const p of L2) await click(p); await key("Escape");
    assert.equal(await size(), 2, "control: the line is placed");
    await click([5, 5]); await undo(); assert.equal(await size(), 2); assert.equal(await tool(), "pcb-draw");
    await undo(); assert.equal(await held(), start);
  });
  await check("length tuning: undo ends the tuning, not the edit before it", async () => {
    await setup([track("a", "D0", [[10, 10], [40, 10]])]);
    await page.evaluate(() => WaffleNavHost.edit(() => { WaffleNavHost.doc().items[0].width = .4; }, undefined, [WaffleNavHost.doc().items[0]]));
    const before = await held();
    await act("length-tune", 200); await click([20, 10], {}); await wait(150);
    assert.ok(await live(), "tuning is live");
    await undo(); assert.equal(await held(), before); assert.equal(await live(), false); assert.match(await status(), /Length tuning cancelled/);
    await undo(); assert.notEqual(await held(), before, "the next undo takes the edit back");
  });

  // ------------------------------------------------------------ general commands under a live operation
  for (const op of ["single", "pair", "bus"]) {
    const o = OPS[op], mod = "ControlOrMeta+";
    for (const [name, run] of Object.entries({cut:() => key(mod + "x"), "menu cut":() => act("cut"), delete:() => act("delete"), duplicate:() => act("duplicate"), "align top":() => act("align-top", 200), lock:() => act("lock")}))
      await check(op + ": " + name + " with nothing selected is refused", async () => {
        await o.start(true); const before = await held();
        await run();
        assert.equal(await held(), before, "the board is as it was"); assert.ok(await live(), "the route goes on");
        assert.match(await status(), /^Nothing is selected, and the route is still under way/);
      });
    for (const [name, gone] of [["unroute-all", true], ["delete-net-copper", false]])
      await check(op + ": " + name + " finishes the route first", async () => {
        await o.start(true); const before = await held(), n = await size(), depth = await steps();
        await act(name, 400);
        assert.equal(await live(), false);
        if (gone) { assert.equal(await size(), 2, "all the copper went, the new included"); await undo(); }
        assert.equal(await size(), n + o.kept, "the route is in the document"); assert.equal(await steps(), depth + 1);
        await undo(); assert.equal(await held(), before);
      });
    await check(op + ": cut with everything selected takes the old copper and keeps the route", async () => {
      await o.start(true); const n = await size();
      await page.evaluate(() => WaffleNavHost.act("select-all")); await key(mod + "x", 200);
      assert.equal(await live(), false, "the route was finished"); assert.equal(await size(), o.kept);
      await undo(); assert.equal(await size(), n + o.kept);
    });
    await check(op + ": Tab goes to the width", async () => {
      await o.start(true); await key("Tab", 200);
      assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-label")), "Width (mm)");
    });
    await check(op + ": a flip of the view keeps the layer", async () => {
      await o.start(true); await act("flip-board", 200);
      assert.equal(await page.evaluate(() => WaffleNavHost.activeLayer()), "Top"); assert.ok(await live());
      await key("Escape"); assert.equal(await page.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "via").length), 0);
      await act("flip-board", 200);
    });
    await check(op + ": redo is refused with a reason", async () => {
      await o.start(true); await key(mod + "Shift+z"); assert.match(await status(), /Finish or cancel the route first/);
    });
  }
  await check("the layer keys skip a plane while routing, and only then", async () => {
    await setup(BOARD);
    const copper = await page.evaluate(() => {
      const h = WaffleNavHost, d = h.doc(), S = WaffleStackup;
      h.edit(() => { d.stackup = S.build(["Signal", "Plane", "Signal", "Signal"]); }, undefined, [{doc:d, items:[], fields:true}]);
      return S.stored(d).layers.filter(S.isCopper).map(l => [l.key, l.type]);
    });
    const walk = async () => { const seen = []; for (let k = 0; k < copper.length; k++) { await key("+"); seen.push(await page.evaluate(() => WaffleNavHost.activeLayer())); } return new Set(seen); };
    const planes = copper.filter(l => l[1] === "Plane").map(l => l[0]); assert.ok(planes.length, "control: the stack has planes");
    assert.ok((await walk()).has(planes[0]), "control: at rest + reaches a plane");
    await page.evaluate(() => WaffleNavHost.setLayer("Top")); await act("route", 150); await click([10, 10]); await move([20, 10]);
    await key("+");
    assert.equal(await page.evaluate(() => WaffleNavHost.activeLayer()), copper[2][0], await status());
  });
  await check("starting a bus clears the selection", async () => {
    await OPS.bus.start(false); assert.equal(await page.evaluate(() => WaffleNavHost.selection().length), 0);
  });
  await check("a command that edits finishes a drawing first", async () => {
    await OPS.region.start(true); const depth = await steps();
    await page.evaluate(() => { const h = WaffleNavHost, v = h.doc().items.find(i => i.id === "v"); h.edit(() => { v.x = 51; }, undefined, [v]); });
    assert.equal(await steps(), depth + 2, "the region, then the edit"); assert.equal(await size(), 2);
    await key("Escape"); await key("Escape"); await undo(); assert.equal(await point("v"), "[50,30]"); assert.equal(await size(), 2);
  });

  for (const op of ["single", "pair", "bus", "region"]) await check(op + ": the first save of a project keeps what is laid", async () => {
    await OPS[op].start(true); const n = await size();
    await key("ControlOrMeta+s", 300); await page.waitForFunction(() => /^Saved /.test(document.querySelector("#status").textContent), null, {timeout:15000});
    assert.equal(await size(), n + OPS[op].kept); assert.equal(await live(), false);
  });

  // ------------------------------------------------------------ drags and held objects
  const REGION = {id:"g", kind:"graphic", layer:"Top", points:[[10, 10], [30, 10], [30, 25], [10, 25]], fill:true, closed:true, width:0};
  async function earlier() {
    await page.evaluate(() => { const h = WaffleNavHost, v = h.doc().items.find(i => i.id === "v"); h.edit(() => { v.x = 51; }, undefined, [v]); }); await wait(40);
  }
  async function vertexDrag(mid) {
    await setup([REGION, VIA], ["g"]); await earlier(); await page.evaluate(() => WaffleNavHost.select(["g"], "g")); await wait(80);
    await move([30, 25]); await page.mouse.down(); await move([34, 28]); await mid?.(); await move([35, 30]); await page.mouse.up(); await wait(120);
  }
  await check("control: a vertex drag commits", async () => { await vertexDrag(); assert.notEqual(await point("g"), JSON.stringify(REGION.points)); });
  for (const [name, mid] of [["Escape", () => key("Escape")], ["undo", undo], ["Delete", () => key("Delete")], ["a tool", () => act("pcb-pad")]])
    await check("vertex drag, " + name + ": the shape is restored and the release commits nothing", async () => {
      let depth; await vertexDrag(async () => { depth = await steps(); await mid(); });
      assert.equal(await point("g"), JSON.stringify(REGION.points)); assert.equal(await point("v"), "[51,30]", "the edit before it stays");
      assert.equal(await steps(), depth);
    });
  await check("a drawing tool's keys during a drag put the object back and start the tool", async () => {
    await setup([VIA], ["v"]); await move([50, 30]); await page.mouse.down(); await move([47, 33]); await move([45, 34]);
    await key("p"); await key("l", 200); await page.mouse.up(); await wait(60);
    assert.equal(await point("v"), "[50,30]"); assert.doesNotMatch(await status(), /Internal error/); assert.equal(await tool(), "pcb-draw");
    for (const p of L2) await click(p); await key("Escape"); assert.equal(await size(), 2, "the tool draws");
  });
  const holds = {
    drag:async () => { await move([50, 30]); await page.mouse.down(); await move([52, 32]); await move([54, 33]); },
    "move selection":async () => { await page.evaluate(() => WaffleNavHost.select(["v"], "v")); await act("move-selection", 200); await click([51, 30]); await move([54, 33]); }
  };
  for (const [hold, start] of Object.entries(holds)) {
    await check("control: " + hold + " moves the via", async () => {
      await setup([VIA, track("t", "A", [[5, 5], [15, 5]])]); await earlier(); if (hold === "drag") await undo();
      await start(); await page.mouse.up(); if (hold !== "drag") await click([54, 33]); await wait(100);
      assert.notEqual(await point("v"), hold === "drag" ? "[50,30]" : "[51,30]");
    });
    for (const [name, run, edits] of [["undo", undo, 0], ["Escape", () => key("Escape"), 0], ["unroute all", () => act("unroute-all", 300), 1]])
      await check(hold + ", " + name + ": the move is cancelled", async () => {
        await setup([track("t", "A", [[5, 5], [15, 5]]), {...VIA, net:""}]); await earlier();
        const v = hold === "drag" ? [51, 30] : null, depth = await steps();
        if (v) { await move(v); await page.mouse.down(); await move([52, 32]); await move([54, 33]); } else await start();
        await run(); await move([55, 34]); await page.mouse.up(); await wait(120);
        assert.equal(await point("v"), "[51,30]", "back where it was, with the edit before the move");
        assert.equal(await steps(), depth + edits); assert.equal(await page.evaluate(() => WaffleNavHost.doc().items.length), 2 - edits);
      });
  }
  await check("a repour during a drag pours around where the object is", async () => {
    await setup([POUR, {...VIA, x:10, y:25, net:"A"}]); await move([10, 25]); await page.mouse.down(); await move([12, 27]); await move([40, 20]);
    await act("repour", 600); await page.mouse.up(); await wait(100);
    assert.equal(await point("v"), "[10,25]");
    assert.equal(await page.evaluate(() => { const h = WaffleNavHost, d = h.doc(); return WafflePolygonPour.stale(d, h.defs()).length; }), 0, "no stale copper");
  });
  await check("undo while an object is being placed drops it and keeps the last edit", async () => {
    await setup([VIA]); await earlier(); const before = await held();
    await page.evaluate(() => WaffleNavHost.select(["v"], "v")); await act("duplicate", 200); await move([20, 20]);
    assert.equal(await tool(), "paste", "control: the copy is held");
    await undo(); assert.equal(await tool(), "select"); assert.equal(await held(), before); assert.match(await status(), /Placement cancelled/);
  });
  for (const button of ["middle", "right"]) await check("a pan with the " + button + " button does not drop a move", async () => {
    await setup([VIA]); await page.evaluate(() => WaffleNavHost.select(["v"], "v")); await act("move-selection", 200); await click([50, 30]); await move([45, 25]);
    const s = await at([45, 25]); await page.mouse.down({button}); await page.mouse.move(s[0] + 40, s[1] + 20, {steps:3}); await page.mouse.up({button}); await wait(60);
    assert.ok(await live(), "still held"); await click([40, 20]); assert.equal(await live(), false);
    assert.equal(await point("v"), "[40,20]", "the click places it");
  });

  // ------------------------------------------------------------ typed coordinates
  const typed = async points => { for (const [x, y] of points) { await page.evaluate(([x, y]) => WaffleCommandBar.run("x " + x + " " + y), [x, y]); await wait(40); } };
  const TYPED = {"pcb-pad":[L2.slice(0, 1), 1], "pcb-line":[L2, 1, "Enter"], "pcb-region":[L3, 1, "Enter"], "pcb-fill":[L2.with(1, [15, 30]), 1], "pcb-keepout-track":[L2, 1, "Enter"], "pcb-keepout-fill":[L2.with(1, [15, 30]), 1],
    "pcb-keepout-region":[L3, 1, "Enter"], "pcb-arc-center":[L3, 1], "pcb-arc-edge":[L2, 1], "pcb-dim-linear":[L3, 1], "board-cutout-rect":[L2.with(1, [15, 30]), 1], "board-cutout-poly":[L3, 1, "Enter"],
    "room-rect":[L2.with(1, [15, 30]), 1], "pcb-pour-cutout":[L3, 1, "Enter"], via:[L2.slice(0, 1), 1]};
  for (const [a, [points, made, end]] of Object.entries(TYPED)) await check("typed coordinates: " + a, async () => {
    await setup([VIA]); await act(a, 150); await move([40, 5]);
    await typed(points); if (end) { await page.evaluate(() => WaffleNavHost.canvas().focus()); await key(end, 150); }
    assert.equal(await size(), 1 + made, await status());
  });
  await check("typed coordinates: a route", async () => {
    await setup(BOARD); await act("route", 150); await typed([[10, 10], [20, 10], [24, 16]]); assert.ok(await live()); await act("select"); assert.equal(await size(), BOARD.length + 1);
  });
  await check("typed coordinates land on the point", async () => {
    await setup([VIA]); await act("pcb-pad", 150); await typed([[12.5, 7]]);
    assert.deepEqual(await page.evaluate(() => { const i = WaffleNavHost.doc().items.at(-1); return [i.x, i.y]; }), [12.5, 7]);
  });
  await check("a tool that takes no typed point says so", async () => {
    await setup([VIA]); await act("board-edit-vertices", 150);
    assert.match(await page.evaluate(() => WaffleCommandBar.run("x 5 5")), /takes no typed points/);
  });
  await check("Enter takes the net under the pointer, as a click does", async () => {
    for (const how of ["click", "Enter"]) {
      await setup([VIA]); await act("pcb-fill", 150); await move([50, 30]);
      if (how === "click") await click([50, 30]); else await key("Enter");
      await click([55, 35]); assert.equal(await page.evaluate(() => WaffleNavHost.doc().items.at(-1).net), "GND", how);
    }
  });

  // ------------------------------------------------------------ what keys and commands answer
  await check("a bus says that its width is fixed", async () => { await OPS.bus.start(true); await key("3"); assert.match(await status(), /bus width is fixed once it has left its start/); });
  await check("a bus says which keys drop its vias", async () => {
    await OPS.bus.start(true); await key("2"); assert.match(await status(), /^Change layer \(\+ \/ .\) to drop a via array/);
    await act("select"); assert.equal(await live(), false);
  });
  await check("gloss on finish is refused for a pair and leaves the preference", async () => {
    await OPS.pair.start(true); const was = await page.evaluate(() => WafflePref.get("routing.glossEffort"));
    await page.evaluate(() => WaffleNavHost.executeKey("route-gloss-effort")); await wait(60);
    assert.match(await status(), /applies to single tracks/); assert.equal(await page.evaluate(() => WafflePref.get("routing.glossEffort")), was);
  });
  await check("Delete net copper says how much locked copper it kept", async () => {
    await setup([track("a", "D0", [[5, 5], [15, 5]]), {...track("b", "D0", [[5, 8], [15, 8]]), locked:true}], ["a"]); await act("delete-net-copper", 400);
    assert.match(await status(), /Un-routed 1 track.*on net D0 \(1 locked kept\)/); assert.equal(await size(), 1);
  });
  await check("dragging a via off locked tracks says they stay", async () => {
    const t = (id, p) => ({...track(id, "GND", [p, [50, 30]]), locked:true});
    await setup([t("a", [40, 30]), t("b", [50, 20]), VIA], ["v"]); await move([50, 30]); await page.mouse.down(); await move([47, 33]); await move([45, 34]); await page.mouse.up(); await wait(250);
    assert.notEqual(await point("v"), "[50,30]"); assert.match(await status(), /2 locked tracks left behind/);
  });
  await check("board text goes to the overlay of the active side and says so", async () => {
    await setup([VIA]); await page.evaluate(() => { WaffleNavHost.setLayer("Bottom"); WaffleNavHost.hiddenLayers().add("Bottom silk"); });
    await act("label", 150); await click([20, 20]); await page.locator("dialog[open] input, dialog[open] textarea").first().waitFor(); await key("Enter", 200);
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().items.at(-1).layer), "Bottom silk"); assert.equal(await page.evaluate(() => WaffleNavHost.hiddenLayers().has("Bottom silk")), false);
    assert.match(await status(), /^Text placed on Bottom (?:Overlay|Silk)/i);
  });
  await check("the Via button hands Enter to the canvas", async () => {
    await setup([VIA]); await page.locator('#tools [data-action="via"]').click(); await move([20, 20]); await key("Enter"); assert.equal(await size(), 2);
  });
  await check("Delete removes no vertex once the pointer has left the canvas", async () => {
    await setup([REGION], ["g"]); await move([30, 25]); await page.mouse.move(1430, 500); await wait(80); await key("Delete", 120); assert.equal(await size(), 0);
  });
  await check("menus of filled copper and of a pour name no other command's keys", async () => {
    for (const [items, want, where] of [[[REGION], "Edit outline", [12, 20]], [[POUR], "Pour properties…", [10, 15]]]) {
      await setup([...items, VIA], [items[0].id]); await click(where, {button:"right"}); const row = page.getByRole("menuitem", {name:new RegExp("^" + want)}); await row.waitFor({timeout:3000}).catch(async () => assert.fail("menu: " + (await page.getByRole("menuitem").allTextContents()).filter(Boolean).join(" | ").slice(0, 300)));
      assert.equal((await row.textContent()).trim(), want); await key("Escape");
    }
  });
  await check("drawing tools do not arm in 3D", async () => {
    await setup([VIA]); await act("view-3d", 1500); await act("pcb-pad", 200);
    const s = await status(), t = await tool(); await act("view-2d", 300); assert.match(s, /Press 2 to return to the 2D layout/); assert.equal(t, "select");
  });
  await check("saving during a drag says that it waits", async () => {
    await setup([VIA], ["v"]); await move([50, 30]); await page.mouse.down(); await move([47, 33]); await key("ControlOrMeta+s"); assert.match(await status(), /Saving when the move ends/);
    await key("Escape"); await page.mouse.up(); await wait(200); assert.equal(await point("v"), "[50,30]");
  });

  // ------------------------------------------------------------ layers, focus and the drawing documents
  await check("the pour follows the active layer", async () => {
    await setup([VIA]); await act("pcb-polygon", 150); await page.evaluate(() => WaffleNavHost.setLayer("Bottom")); for (const p of L3) await click(p); await act("select");
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().items.at(-1).layer), "Bottom");
  });
  await check("a click on a layer tab keeps the keys on the drawing", async () => {
    await setup([VIA]); await act("pcb-region", 150); for (const p of L3) await click(p);
    await page.locator('.layer-bar [data-layer="Bottom"]').click(); await key("Enter", 120);
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().items.at(-1).layer), "Bottom"); assert.equal(await size(), 2);
  });
  const drawing = async () => {
    await setup([VIA]);
    await page.evaluate(() => { const h = WaffleNavHost, p = h.project(), d = WaffleDrawing.create(p, {preset:"empty", name:"Sheet"}); h.edit(() => { p.documents.push(d); }, undefined, [{doc:d, items:[], fields:true}]); h.selectDocument(d.id); });
    await wait(300); await act("fit", 400);
    const [ox, oy] = await page.evaluate(() => WaffleDrawing.sheetOrigins(WaffleNavHost.doc().drawing)[0]);
    await act("drawing-line", 150); return [[30, 230], [80, 230], [80, 260]].map(([x, y]) => [ox + x, oy + y]);
  };
  const lines = () => page.evaluate(() => (WaffleNavHost.doc().drawing.lines || []).length);
  await check("drawing document: undo takes back a point of the line", async () => {
    const P = await drawing(), n = await steps(); for (const p of P) await click(p);
    await undo(); await undo(); assert.equal(await steps(), n); await click(P[1]); await key("Enter", 120);
    assert.equal(await lines(), 1); assert.equal(await page.evaluate(() => WaffleNavHost.doc().drawing.lines[0].points.length), 2);
  });
  for (const [name, leave, kept] of [["Select", () => act("select"), 1], ["Escape", () => key("Escape"), 1], ["another document", () => other(), 1]])
    await check("drawing document: " + name + " places the line and ends the tool", async () => {
      const P = await drawing(), n = await size(); for (const p of P.slice(0, 2)) await click(p);
      await leave(); await wait(60); assert.equal(await size(), n + kept, await status()); assert.equal(await live(), false);
    });
  await check("drawing document: typed coordinates", async () => {
    const P = await drawing(), n = await lines(); await typed(P.slice(0, 2)); await page.evaluate(() => WaffleNavHost.canvas().focus()); await key("Enter", 120); assert.equal(await lines(), n + 1);
  });

  await page.close();
  if (failures.length) { console.error(failures.join("\n")); throw Error(failures.length + " of " + checks + " live-tool checks failed"); }
  console.log("PASS live tools: " + checks + " checks of leaving, undoing, editing under and typing into a live operation");
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"},
    browser => module.exports(browser),
    error => {console.error(error.message); process.exitCode = 1;});
}
