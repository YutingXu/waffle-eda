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

// All checks, or with share K of N every Nth one from the Kth on: integration-browser.cjs takes them in two steps.
module.exports = async function liveTools(browser, share = 1, shares = 1) {
  const page = await browser.newPage({viewport:{width:1440, height:900}, reducedMotion:"reduce"});
  const errors = [], failures = []; let checks = 0, asked = 0, units = "mm";
  page.on("pageerror", e => { if (!/document is sandboxed/.test(e.message)) errors.push(e.message); });  // (a script's own frame)
  const only = process.env.LIVE_TOOLS_ONLY && new RegExp(process.env.LIVE_TOOLS_ONLY);
  const check = async (name, run) => {
    if (asked++ % shares !== share - 1 || only && !only.test(name)) return;
    checks++;
    try { await run(); assert.deepEqual(errors.splice(0), [], "page errors"); }
    catch (e) { failures.push(name + ": " + e.message.split("\n").filter(Boolean).slice(0, 8).join(" ")); }
  };
  const wait = ms => page.waitForTimeout(ms);
  const inPage = (run, arg) => page.evaluate(run, arg);
  const act = async (a, ms = 100) => { await page.evaluate(a => { WaffleNavHost.act(a); }, a); await wait(ms); };
  const key = async (k, ms = 80) => { await page.keyboard.press(k); await wait(ms); };
  const undo = () => key("ControlOrMeta+z");
  const status = () => page.evaluate(() => document.querySelector("#status").textContent);
  const tool = () => page.evaluate(() => WaffleNavHost.tool());
  const at = p => page.evaluate(p => { const h = WaffleNavHost, b = h.canvas().getBoundingClientRect(), s = h.view().worldToScreen(p); return [b.left + s[0], b.top + s[1]]; }, p);
  const move = async p => { await page.mouse.move(...await at(p), {steps:2}); await wait(30); };
  const click = async (p, o = {}) => { await move(p); await page.mouse.down(o); await page.mouse.up(o); await wait(50); };
  // What the first documents hold: the board's and the sheet's items, and the board's own shape, cutouts, rooms and layer stack.
  const held = () => page.evaluate(() => JSON.stringify(WaffleNavHost.project().documents.map(d => [d.items, d.outline, d.boardShape?.cutouts?.length || 0, d.rooms?.length || 0, d.stackup || 0, d.drawing?.lines || 0])));
  const size = () => page.evaluate(() => WaffleNavHost.project().documents.reduce((n, d) => n + d.items.length + (d.boardShape?.cutouts?.length || 0) + (d.rooms?.length || 0) + (d.stackup?.stiffeners?.length || 0) + (d.stackup?.bends?.length || 0) + Math.max(0, (d.stackup?.regions?.length || 0) - 1) + (d.drawing?.lines?.length || 0), 0));
  const steps = () => page.evaluate(() => WaffleNavHost.undoSteps().history.length);
  const point = id => page.evaluate(id => { const i = WaffleNavHost.doc().items.find(i => i.id === id); return JSON.stringify(i.points || [i.x, i.y]); }, id);
  const live = () => page.evaluate(() => !!WaffleNavHost.editInProgress());
  async function setup(items, select = [], kind = "pcb") {
    await page.evaluate(async a => {
      const h = WaffleNavHost, p = Waffle.project("Live", [a.DEF]), d = p.documents.find(d => d.kind === a.kind); p.units = a.units;
      const board = p.documents.find(d => d.kind === "pcb");
      board.outline = [[0, 0], [60, 0], [60, 40], [0, 40]]; board.grid = .5;
      d.items = a.items;
      await h.replaceProject(p, {force:true, copy:true});
      h.selectDocument(p.documents.find(d => d.kind === a.kind).id);
      h.setLayer("Top"); h.act("select");
      if (a.kind === "pcb") h.view().fit(h.doc(), h.defs(), "board"); else h.view().restoreCamera({...h.view().camera(), cx:15, cy:15, scale:14});
      h.redraw();
    }, {items, kind, units, DEF});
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
  // __added(name): an entry that a module added to liveTools. Adding it again puts it first, as a module that loads last does.
  await page.addInitScript(() => {
    const added = []; let h; globalThis.__added = name => added.find(t => { try { return t.name === name; } catch { return false; } });   // (a drawing's tool has no name while none is in hand)
    Object.defineProperty(globalThis, "WaffleNavHost", {configurable:true, get:() => h, set(v) { const add = v.addLiveTool; h = v; v.addLiveTool = t => { added.push(t); return add(t); }; }});
  });
  await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
  await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
  await page.evaluate(() => WaffleLazy.need(["WafflePolygonPour", "WafflePCBDrawUI", "WafflePCBEdit", "WaffleRouter", "WaffleLength", "WaffleMultiRoute", "WaffleAltiumKeys",
    "WaffleKeymapPresets", "WaffleDrawing", "WaffleRooms", "WaffleRigidFlex", "WafflePastePlan", "Waffle3D"].filter(n => WaffleLazy.modules().includes(n))).then(() => WaffleLazy.need("WaffleCommandBar")));

  // ------------------------------------------------------------ a live operation, and each way of leaving it
  const coldLoad = async () => {
    const a = await page.evaluate(() => ["teardrops", "fanout", "autoroute-all", "annotate-quiet"].find(a => { const n = WaffleLazy.forAction(a, "pcb"); return n && !WaffleLazy.has(n); })); assert.ok(a, "control: a command whose module is not loaded");
    await act(a, 50); await page.waitForFunction(a => WaffleLazy.has(WaffleLazy.forAction(a, "pcb")), a); await wait(400); const said = await status();
    await page.evaluate(() => document.querySelectorAll("dialog[open]").forEach(d => d.close())); await key("Escape"); assert.doesNotMatch(said, /Loading/);
  };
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
    stiffener:{start:draw("add-stiffener", L3), kept:1, says:/^Stiffener 1 added on the bottom side/},
    "bend line":{start:draw("add-bend-line", [[5, 20]]), kept:0, says:/unfinished shape was discarded|Cancelled/},
    "region split":{start:draw("split-region", [[30, -2], [30, 42]]), kept:0, says:/unfinished shape was discarded|Cancelled/, rightClick:1},
    slice:{start:draw("polygon-slice", [[1, 25], [25, 25]], [POUR]), kept:0, says:/unfinished shape was discarded|Cancelled/, rightClick:1}
  };
  await check("a command that loads its module after ending a route leaves no Loading message", async () => { await OPS.single.start(true); await coldLoad(); });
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
    for (const [name, run] of Object.entries({cut:() => key(mod + "x"), "menu cut":() => act("cut"), delete:() => act("delete"), duplicate:() => act("duplicate"), "align top":() => act("align-top", 200), lock:() => act("lock"), "delete net copper":() => act("delete-net-copper", 200)}))
      await check(op + ": " + name + " with nothing selected is refused", async () => {
        await o.start(true); const before = await held();
        await run();
        assert.equal(await held(), before, "the board is as it was"); assert.ok(await live(), "the route goes on");
        assert.match(await status(), /^Select (?:an object first|two or more objects|a track or via on a net first)\. The route is still under way/);
      });
    for (const [name, gone] of [["unroute-all", true], ["delete-net-copper", false]])
      await check(op + ": " + name + " finishes the route first", async () => {
        await o.start(true); const before = await held(), n = await size(), depth = await steps();
        await page.evaluate(() => WaffleNavHost.setHighlight("GND")); // (the net whose copper goes: it has none)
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
    await OPS.region.start(true); const depth = await steps(), kinds = () => page.evaluate(() => WaffleNavHost.doc().items.map(i => i.kind).join());
    await act("unroute-all", 300);
    assert.equal(await steps(), depth + 2, "the region, then the command"); assert.equal(await kinds(), "graphic");
    await undo(); assert.equal(await kinds(), "via,graphic"); await undo(); assert.equal(await kinds(), "via");
  });

  // ------------------------------------------------------------ edits nobody made at the canvas: the operation goes on
  // (A refill that lands, a script and MCP all arrive as host.edit; a script and MCP name their scope.)
  const background = {
    "a refill or another late edit":() => page.evaluate(() => { const h = WaffleNavHost, v = h.doc().items.find(i => i.id === "v"); h.edit(() => { v.x = 51; }, undefined, [v]); }),
    "a script's edit":() => page.evaluate(() => { const h = WaffleNavHost, v = h.doc().items.find(i => i.id === "v"); h.edit(() => { v.x = 51; }, "Script", [v], {documents:[h.doc().id]}); }),
    "an edit of another document":() => page.evaluate(() => { const h = WaffleNavHost, d = h.project().documents.find(d => d.id !== h.doc().id), w = {id:"w9", kind:"wire", points:[[0, 0], [5, 0]]};
      h.edit(() => { d.items.push(w); }, "Script", [{doc:d, items:[w]}], {documents:[d.id]}); })
  };
  const withVia = op => async laid => { BOARD.push({...VIA}); try { await OPS[op].start(laid); } finally { BOARD.pop(); } };
  for (const [op, start, kept] of [["single", withVia("single"), 1], ["bus", withVia("bus"), 3], ["region", OPS.region.start, 1], ["pour", OPS.pour.start, 1]])
    for (const [name, edit] of Object.entries(background)) await check(op + ": " + name + " leaves it running", async () => {
      await start(true); const n = await size(), depth = await steps();
      await edit(); await wait(60);
      assert.ok(await live(), "still under way; " + await status()); assert.equal(await steps(), depth + 1, "only the edit");
      const extra = await size() - n; await act("select"); assert.equal(await size(), n + extra + kept); assert.equal(await steps(), depth + 2);
    });
  await check("a script's second edit does not take the route laid between into its step", async () => {
    await withVia("single")(false); await act("select");
    const edit = (x, previous) => page.evaluate(([x, previous]) => { const h = WaffleNavHost, v = h.doc().items.find(i => i.id === "v");
      const r = h.edit(() => { v.x = x; }, "Script", [v], {documents:[h.doc().id], previous:previous ? globalThis.__checkpoint : undefined}); globalThis.__checkpoint = r.checkpoint; return r.amended; }, [x, previous]);
    await edit(51, false); const n = await size(), depth = await steps();
    await act("route", 150); await click([10, 10]); await click([20, 10]); await click([24, 16]); await move([30, 16]);
    await edit(52, true); await act("select"); assert.equal(await size(), n + 1);
    for (let k = await steps() - depth; k > 0; k--) { const v = await point("v"), had = await size(); await undo(); assert.ok(await size() === had || await point("v") === v, "one undo takes back the route or the script's edit, not both"); }
  });
  await check("Properties: an edit the user makes there finishes the route first", async () => {
    await OPS.single.start(true); const depth = await steps();
    await page.evaluate(() => { WaffleNavHost.select(["j1"], "j1"); }); await wait(150);
    const field = page.locator('#inspector [aria-label="Comment"]').first(); await field.fill("NEW"); await field.press("Enter"); await wait(150);
    assert.equal(await live(), false); assert.equal(await steps(), depth + 2); assert.equal(await size(), BOARD.length + 1);
  });

  // (A panel need not know of live tools: tests/editor/browser-panel-edits.cjs goes through all of them with a move held.)
  await check("an edit in any other panel finishes the route first, one undo for each", async () => {
    await OPS.single.start(true); const depth = await steps(), classes = () => page.evaluate(() => JSON.stringify(WaffleNavHost.project()).split("PANELCLASS").length - 1);
    await act("component-classes", 400); await page.getByRole("button", {name:"New class", exact:true}).click();
    const field = page.locator('[aria-label="New class name"]'); await field.fill("PANELCLASS"); await field.press("Enter"); await wait(150);
    assert.equal(await live(), false); assert.equal(await steps(), depth + 2); assert.equal(await size(), BOARD.length + 1); assert.ok(await classes());
    await page.evaluate(() => WaffleNavHost.canvas().focus()); await undo(); assert.equal(await classes(), 0); assert.equal(await size(), BOARD.length + 1, "the route stays"); await undo(); assert.equal(await size(), BOARD.length);
    await page.evaluate(() => { if (WaffleDock.panels().some(p => p.id === "component-classes" && p.open)) WaffleDock.toggle("component-classes"); });
  });
  await check("an edit that lands by itself under a route leaves the route", async () => {
    await OPS.single.start(true); const depth = await steps();
    await page.evaluate(() => new Promise(done => setTimeout(() => { const h = WaffleNavHost, d = h.doc(); h.edit(() => { d.grid = .25; d.items[0].value = "9k"; }, undefined, [d.items[0]]); done(); }))); await wait(80);
    assert.ok(await live()); assert.equal(await steps(), depth + 1); assert.equal(await size(), BOARD.length);
  });
  await check("a fill that ends during a move waits for it: Escape does not take it away", async () => {
    await setup([POUR, {...VIA, x:10, y:25, net:"GND"}, {...VIA, id:"w", net:"A"}], ["w"]);
    const filled = () => page.evaluate(() => !!WaffleNavHost.doc().items.find(i => i.id === "p").copperBasis);
    assert.equal(await filled(), false, "control: no copper yet");
    // The refill starts with the object in the hand, as one a panel or a script asked for does.
    await move([50, 30]); await page.mouse.down(); await move([47, 28]);
    await page.evaluate(() => { const h = WaffleNavHost; void WafflePolygonPour.repour(h.doc(), h.defs(), {project:h.project()}, fn => h.edit(fn, undefined, () => WafflePolygonPour.repourHint(h.doc())), h.info); });
    await wait(700); assert.ok(await live(), "the move goes on"); await key("Escape"); await page.mouse.up(); assert.equal(await point("w"), "[50,30]");
    for (let k = 0; k < 40 && !await filled(); k++) await wait(100);
    assert.ok(await filled(), "the pour is filled once the move has ended");
  });

  // ------------------------------------------------------------ the project replaced beneath it by another window
  const refresh = (change, same) => page.evaluate(([change, same]) => { const h = WaffleNavHost, p = JSON.parse(JSON.stringify(h.project())), d = p.documents.find(d => (d.id === h.doc().id) === same);
    for (const c of change) { const in_ = p.documents.find(d => d.items.some(i => i.id === c.id)) || d, k = in_.items.findIndex(i => i.id === c.id); if (c.gone) in_.items.splice(k, 1); else if (k < 0) in_.items.push(c); else Object.assign(in_.items[k], c); }
    return h.replaceProject(p, {force:true, dirty:false, workspaceMirror:true, document:d.id}); }, [change || [], same]);
  for (const op of ["single", "pair", "bus", "region", "line"]) await check(op + ": a refresh that shows another document drops it and says so", async () => {
    await OPS[op].start(true); const n = await size(), depth = await steps();
    await refresh(null, false); await wait(150);
    assert.equal(await size(), n, "nothing is written to either document"); assert.equal(await steps(), depth); assert.equal(await live(), false);
    assert.match(await status(), /was cancelled: the project changed in another window/);
  });
  const copper = () => page.evaluate(had => { const d = WaffleNavHost.doc(), n = v => +v.toFixed(4); return d.items.filter(i => !had.includes(i.id)).map(i => [i.kind, i.net, i.layer, i.width || i.diameter, (i.points || [[i.x, i.y]]).map(p => p.map(n)).join(" ")].join()).sort(); }, [...BOARD.map(i => i.id), "far"]);
  const FAR = track("far", "X", [[50, 35], [55, 35]]);
  // Each goes on from what was laid, as if nothing had happened: with a width, a via and another layer too.
  const LAID = {single:async () => {}, pair:async () => {}, bus:async () => {},
    "single with a via":async () => { await page.evaluate(() => { WaffleNavHost.executeKey("route-width"); }); await move([32, 20]); await page.evaluate(() => WaffleNavHost.executeKey("route-layer-next")); await wait(80); await click([34, 22]); },
    "pair with a corner taken back":async () => { await click([30, 24]); await key("Backspace"); }};
  for (const [name, more] of Object.entries(LAID)) await check(name + ": a refresh of the same document keeps the corners laid", async () => {
    const end = async () => { await click([36, 26]); const depth = await steps(); await act("select"); assert.equal(await live(), false); assert.equal(await steps(), depth + 1); return copper(); };
    const start = async () => { await OPS[name.split(" ")[0]].start(true); await more(); };
    await start(); const want = await end(); assert.ok(want.length, "control: copper is laid");
    if (/via/.test(name)) assert.ok(want.some(c => /^via/.test(c)) && new Set(want.map(c => c.split(",")[2])).size > 2, "control: " + want.join("; "));
    await start(); const before = await held(), layer = await page.evaluate(() => WaffleNavHost.activeLayer());
    await refresh([FAR], true); await wait(150);
    assert.ok(await live(), "the route goes on: " + await status()); assert.equal(await page.evaluate(() => WaffleNavHost.activeLayer()), layer);
    assert.equal(JSON.parse(await held()).flatMap(d => d[0]).length, JSON.parse(before).flatMap(d => d[0]).length + 1, "the refresh places nothing of the route");
    assert.deepEqual(await end(), want); assert.equal(await size(), BOARD.length + 1 + want.length);
  });
  await check("a refresh that walls in the start keeps the route and says what is gone", async () => {
    const wall = {id:"far", kind:"track", width:.4, layer:"Top", net:"X", points:[[9, 9], [11.2, 9], [11.2, 10.6], [9, 10.6], [9, 9]]};
    await OPS.single.start(true); await refresh([wall], true); await wait(150);
    assert.ok(await live()); assert.match(await status(), /part of the route no longer fits/); await act("select");
  });
  for (const op of ["single", "pair", "bus"]) await check(op + ": a refresh that takes away what the route starts from ends it and says so", async () => {
    await OPS[op].start(true); await refresh([{id:op === "bus" ? "s1" : "j1", gone:true}], true); await wait(150);
    assert.equal(await live(), false); assert.match(await status(), /^Route cancelled: the project changed in another window/); assert.deepEqual(await copper(), []);
  });
  await check("second window: a command under a route waits for the route to reach the writer", async () => {
    BOARD.push(track("old", "D1", [[5, 30], [15, 30]])); try { await OPS.single.start(true); } finally { BOARD.pop(); }
    await page.evaluate(() => {
      const h = WaffleNavHost, C = globalThis.WaffleProjectWindowClient, copy = p => JSON.parse(JSON.stringify(p)), ids = p => p.documents.find(d => d.kind === "pcb").items.filter(i => i.kind === "track").length;
      globalThis.__sent = []; globalThis.__client = C;
      globalThis.WaffleProjectWindowClient = {visibleTabs:t => t, probeHere:() => false, routeProbe:() => false, ...C, isMirror:() => true, copyProject:copy, forward:() => Promise.resolve(true),
        submit(before, after) { __sent.push([ids(before), ids(after)]); const next = copy(after);
          return new Promise(resolve => setTimeout(() => h.replaceProject(next, {force:true, dirty:false, workspaceMirror:true, document:h.doc().id}).then(() => resolve({held:true, alone:true})), 120)); }};
    });
    try {
      await act("unroute-all", 900);
      assert.deepEqual(await page.evaluate(() => __sent), [[4, 5], [5, 0]], "the route, then the command on the refreshed project");
    } finally { await page.evaluate(() => { globalThis.WaffleProjectWindowClient = __client; }); }
  });
  await check("single: a refresh that puts another net's pad under the start ends the route and says so", async () => {
    await OPS.single.start(true); await refresh([{id:"j1", y:10 - 1.27}], true); await wait(150);
    assert.equal(await live(), false); assert.match(await status(), /^Route cancelled: the project changed in another window/); assert.deepEqual(await copper(), []);
  });
  // ------------------------------------------------------------ an edit while an object is held, and a turn made before it
  const pose = () => page.evaluate(() => { const i = WaffleNavHost.doc().items.find(i => i.id === "j2"); return [i.x, i.y, i.angle || 0, i.layer, i.value]; });
  const late = () => page.evaluate(() => new Promise(done => setTimeout(() => { const h = WaffleNavHost, i = h.doc().items.find(i => i.id === "j2"); h.edit(() => { i.value = "LATE"; }, undefined, [i]); done(); })));
  const TURNS = {none:[null, 0, "Top"], turn:["Space", 270, "Top"], flip:["l", 0, "Bottom"]};
  for (const [name, [k, angle, side]] of Object.entries(TURNS)) {
    await check("an edit that lands by itself during a mouse drag leaves it going: " + name, async () => {
      await setup(BOARD, ["j2"]); await move([45, 10]); await page.mouse.down(); await move([42, 15]); if (k) await key(k);
      const depth = await steps(), [x, y, ...held] = await pose(); assert.deepEqual(held, [angle, side, "C"]); assert.notEqual(x, 45);
      await late(); assert.ok(await live(), "the drag goes on: " + await status()); assert.deepEqual(await pose(), [x, y, angle, side, "LATE"]);
      await page.mouse.up(); await wait(150); assert.deepEqual(await pose(), [x, y, angle, side, "LATE"]);
      assert.equal(await steps(), depth + 2); await undo(); assert.deepEqual(await pose(), [45, 10, 0, "Top", "LATE"]); await undo(); assert.deepEqual(await pose(), [45, 10, 0, "Top", "C"]);
    });
    if (k) await check("an edit in Properties under a held move puts back its " + name + " and says so", async () => {
      await setup(BOARD, ["j2"]); await act("move-selection", 250); if (await tool() === "pick-point") await click([45, 10]); await move([40, 20]); await key(k);
      const depth = await steps(); assert.deepEqual((await pose()).slice(2, 4), [angle, side], "control: turned in the hand");
      const field = page.locator('#inspector [aria-label="Comment"]').first(); await field.fill("NEW"); await field.press("Enter"); await wait(150);
      assert.ok(await live()); assert.match(await status(), /turn or flip made during the move was put back/);
      await click([38, 22]); await wait(150); assert.deepEqual(await pose(), [38, 22, 0, "Top", "NEW"]); assert.equal(await steps(), depth + 2);
    });
  }
  await check("a schematic part turned in the hand keeps the turn through an edit that lands by itself", async () => {
    await setup([part("j2", "J2", 10, 10)], ["j2"], "schematic"); await act("move-selection", 250); if (await tool() === "pick-point") await click([10, 10]); await move([15, 15]); await key("Space");
    const depth = await steps(), turned = (await pose())[2]; assert.notEqual(turned, 0, "control"); await late(); assert.ok(await live());
    await click([20, 15]); await wait(150); assert.deepEqual((await pose()).slice(2), [turned, "Top", "LATE"]); assert.equal(await steps(), depth + 2);
  });
  await check("an edit made as the drop is announced keeps the drop", async () => {
    await setup([...BOARD, VIA], ["v"]);
    await page.evaluate(() => { const h = WaffleNavHost; let once = 0; h.on("change", () => { if (once++) return; const i = h.doc().items.find(i => i.id === "j2"); h.edit(() => { i.value = "AFTER"; }, undefined, [i]); }); });
    const depth = await steps(); await move([50, 30]); await page.mouse.down(); await move([45, 28]); await page.mouse.up(); await wait(200);
    assert.equal(await point("v"), "[45,28]"); assert.equal((await pose())[4], "AFTER"); assert.equal(await steps(), depth + 2);
    await undo(); assert.equal(await point("v"), "[45,28]"); assert.equal((await pose())[4], "C");
  });
  await check("Via on a silkscreen layer says which layer it changed to; on a sheet it asks for a board", async () => {
    await setup(BOARD); await page.evaluate(() => WaffleNavHost.setLayer("Silk")); await act("via"); assert.match(await status(), /^Vias go on copper: the layer is now Top/); assert.equal(await tool(), "via");
    await setup([], [], "schematic"); await act("via"); assert.match(await status(), /^Open a board layout first/); assert.equal(await tool(), "select");
  });
  // Every board tool, on a key of its own with no condition, as a person can give a command one.
  const BOARD_TOOLS = ["via", "route-diffpair", "route-bus", "length-tune", "length-tune-pair", "length-tune-skew", "length-tune-phase", "polygon-pour", "repour", "via-fence", "fence-edge", "fence-regenerate",
    "arrange-board", "arrange-room", "arrange-rect", "autoplace-proposal", "plan-power-planes", "designators-place", "teardrops", "autoroute-all", "unroute-all", "fanout", "logo", "waffle-icon", "room-move", "rooms-fit", "rooms-show", "room-delete", "room-replicate"];
  const onKey = action => inPage(a => { globalThis.boardKey?.dispose(); globalThis.boardKey = WaffleKeymap.registerCommand({id:"test:board-tool", title:"Board tool", action:a, defaultKeys:["F7"]}); }, action);
  const front = () => inPage(() => ({kind:WaffleNavHost.doc().kind, id:WaffleNavHost.currentId(), tool:WaffleNavHost.tool(), open:document.querySelectorAll("dialog[open], .ui-tool").length}));
  await check("board tools started on a sheet, a drawing or without a board ask for a board and change nothing", async () => {
    const draws = await inPage(async () => { await WaffleLazy.need(["WafflePCBDrawUI", "WaffleRooms", "WaffleDrawing"]); return WafflePCBDrawUI.ACTIONS; }); assert.ok(draws.length > 25);
    for (const where of ["a sheet", "a drawing", "no board"]) {
      await setup([part("a", "J1", 10, 10)], ["a"], "schematic");
      if (where === "no board") await inPage(() => { const h = WaffleNavHost; h.edit(() => { const p = h.project(); p.documents = p.documents.filter(d => d.kind !== "pcb"); }, undefined, h.touchedAll); h.select(["a"], "a"); });
      if (where === "a drawing") { await inPage(() => { const h = WaffleNavHost, p = h.project(), d = WaffleDrawing.create(p, {board:p.documents.find(d => d.kind === "pcb").id, preset:"blank"}); h.edit(() => { p.documents.push(d); }, undefined, h.touchedAll); h.selectDocument(d.id); }); await wait(200); }
      const picked = where === "a drawing" ? [] : ["a"];
      const before = await front(), items = await held(), depth = await steps(); assert.equal(before.kind, where === "a drawing" ? "drawing" : "schematic");
      for (const a of [...draws, ...BOARD_TOOLS]) {
        await onKey(a); await inPage(() => { WaffleNavHost.info("-"); WaffleNavHost.canvas().focus(); }); await key("F7", 0);
        assert.equal(await status(), "Open a board layout first.", a + " on " + where); assert.deepEqual(await front(), before, a + " on " + where);
      }
      await wait(200); assert.deepEqual(await front(), before, where); assert.equal(await status(), "Open a board layout first."); assert.equal(await held(), items); assert.equal(await steps(), depth);
      assert.deepEqual(await inPage(() => WaffleNavHost.selection()), picked, "the selection stays");
    }
  });
  await check("a board tool refused during a wire leaves the wire in hand", async () => {
    for (const a of ["pcb-pad", "repour", "autoroute-all"]) {   // one that edits would otherwise end the wire first
      await setup([], [], "schematic"); await key("Control+w", 150); assert.equal(await tool(), "route"); await click([5, 5]); await move([15, 5]); const depth = await steps();
      await onKey(a); await key("F7"); assert.match(await status(), /^Open a board layout first\./, a); assert.equal(await tool(), "route"); assert.equal(await steps(), depth);
      await click([20, 5]); await key("Escape"); await key("Escape"); assert.equal(await inPage(() => WaffleNavHost.doc().items.filter(i => i.kind === "wire").length), 1, a + ": the wire goes on");
    }
  });
  await check("on a board the same keys start the tool; Measure works on a sheet", async () => {
    await setup(BOARD); for (const [a, t] of [["pcb-pad", "pcb-draw"], ["measure-primitives", "pcb-draw"], ["route-diffpair", "route-diffpair"], ["length-tune", "length-tune"], ["via", "via"]]) { await onKey(a); await key("F7", 200); assert.equal(await tool(), t, a); await key("Escape"); await key("Escape"); }
    await key("p", 30); await key("p", 150); assert.equal(await tool(), "pcb-draw", "P P"); await key("Escape");
    await setup([], [], "schematic"); await key("r", 30); await key("m", 150); assert.equal(await tool(), "measure"); assert.equal((await front()).kind, "schematic");
    await click([5, 5]); await click([15, 5]); assert.match(await status(), /^Sheet distance 10\.16 mm/); await key("Escape");
    await inPage(() => globalThis.boardKey.dispose());
  });
  await check("a window or hint about a board opens that board for its tools", async () => {
    // Two boards: the one asked for is not the one a bare command would find.
    const two = async () => { await setup([], [], "schematic"); return inPage(async () => { const h = WaffleNavHost, b = JSON.parse(JSON.stringify(h.project().documents.find(d => d.kind === "pcb"))); b.id = "board2"; b.name = "Second";
      h.edit(() => { h.project().documents.push(b); }, undefined, h.touchedAll); await WaffleLazy.need(["WaffleSyncStatus", "WaffleMultichannelUI", "WaffleRooms"]); return h.currentId(); }); };
    const sheet = await two(), back = () => inPage(id => { WaffleNavHost.selectDocument(id); }, sheet);
    await inPage(() => { WaffleSyncStatus.hint({board:"board2"}); }); await page.locator(".sync-hint a").click(); await wait(400);
    assert.equal((await front()).id, "board2", "the placement hint"); assert.match(await status(), /arrange/i);
    // The Board shape window in a window of its own stays open over a sheet. The pencil is on a selected cutout.
    await inPage(async () => { const h = WaffleNavHost; await WaffleLazy.need(["WaffleBoardShapeUI", "WaffleBoardShapeEditing"]);
      h.edit(() => { const S = WaffleBoardShape, d = h.doc(); S.apply(d, WaffleBoardShapeEditing.addCutout(S.current(d), S.rect({x:20, y:20, width:5, height:5}).contour), "test"); }, undefined, h.touchedAll); h.act("board-cutouts"); });
    const [shape] = await Promise.all([page.waitForEvent("popup"), page.getByRole("button", {name:/^Pop out .+ to window$/}).click()]);
    await shape.locator(".bsh-cutout-row").click();
    for (const [name, does] of [["Draw rectangle", /^Place rectangular board cutout/], ["Draw polygon", /^Place polygonal board cutout/], ["Edit vertices", /^Edit board shape/], ["Edit outline vertices", /^Edit board shape/]]) {
      await back(); await wait(150); assert.equal((await front()).kind, "schematic"); await shape.getByRole("button", {name, exact:true}).click(); await wait(300);
      assert.equal((await front()).id, "board2", name); assert.equal(await tool(), "pcb-draw", name); assert.match(await status(), does, name);
    }
    await act("select"); await shape.close(); await wait(150);
    // The board the Multichannel window reads: the first one, while a sheet is in front.
    const first = await inPage(() => { const h = WaffleNavHost, b = h.project().documents.find(d => d.kind === "pcb"); h.selectDocument(b.id); h.edit(() => { WaffleRooms.add(b, {name:"R1", points:[[0, 0], [20, 0], [20, 20], [0, 20]]}); }, undefined, h.touchedAll); return b.id; });
    await back(); await inPage(() => { WaffleNavHost.act("multichannel"); }); await page.locator("dialog[open] button", {hasText:"Copy room formats"}).click();
    await page.locator("dialog[open]", {has:page.getByText("Reference room", {exact:true})}).waitFor(); assert.equal((await front()).id, first, "Multichannel");
    await key("Escape");
  });
  await check("a rubber stamp keeps how it was mirrored and turned for the next copy", async () => {
    await setup([part("a", "J1", 10, 10)], ["a"], "schematic"); await act("copy"); await act("rubber-stamp", 200); await move([20, 12]); await key("x");
    await click([20, 12]); await click([30, 12]); await click([40, 12]); await key("Escape");
    const made = await page.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "part" && i.id !== "a").map(({id, ref, x, y, link, ...i}) => JSON.stringify(i)));
    assert.equal(made.length, 3); assert.equal(new Set(made).size, 1, made.join(" ")); assert.match(made[0], /"mirror(?:ed)?":true/, "control: " + made[0]);
  });
  await check("L while a schematic move is held does not start the net label", async () => {
    await setup([part("a", "J1", 10, 10)], ["a"], "schematic"); await act("move-selection", 200); if (await tool() === "pick-point") await click([10, 10]); await move([14, 12]);
    assert.ok(await live()); await key("l"); assert.ok(await live(), "the move goes on"); assert.equal(await tool(), "select"); await key("Escape");
  });
  await check("Delete with the keyboard in a panel leaves the picked panel tab", async () => {
    await setup([VIA]); await page.evaluate(() => WaffleLazy.need(["WafflePanel", "WafflePanelUI"]));
    const at0 = await page.evaluate(() => { const h = WaffleNavHost, p = h.project(), doc = WafflePanel.create(p, {cols:2}); p.documents.push(doc); h.selectDocument(doc.id); h.view().fit(doc, h.defs(), "all"); h.redraw();
      const t = WafflePanel.layout(p, doc).tabs[0].rect; return [(t[0] + t[2]) / 2, (t[1] + t[3]) / 2]; });
    await wait(200); const tabs = () => page.evaluate(() => JSON.stringify(WaffleNavHost.doc().panel.tabs)), before = await tabs();
    await click(at0); await page.evaluate(() => { const b = document.querySelector('[data-dock-panel] button'); b.focus(); }); await key("Delete"); assert.equal(await tabs(), before, "the key is the panel's");
    await page.evaluate(() => WaffleNavHost.canvas().focus()); await key("Delete"); assert.notEqual(await tabs(), before, "control: on the drawing it removes the tab");
  });
  for (const t of ["via", "route"]) await check("the net typed for " + t + " goes with the tool", async () => {
    await setup([{...VIA, net:""}]); await act(t, 200);
    const net = page.locator('#inspector [aria-label="Net"]').first(); await net.fill("GND"); await net.press("Enter"); await wait(120);
    assert.equal(await page.evaluate(() => document.querySelector('#inspector [aria-label="Net"]').value), "GND", "control: it is set");
    await act("select"); await act("via", 200); await click([20, 20]); assert.equal(await page.evaluate(() => WaffleNavHost.doc().items.at(-1).net || ""), "");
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
  // ------------------------------------------------------------ a pan inside a move: the move is still under way
  const panInMove = async () => {
    await setup([...BOARD, VIA], ["v"]); await act("move-selection", 200); await click([50, 30]); await move([40, 25]);
    const s = await at([40, 25]); await page.mouse.down({button:"middle"}); await page.mouse.move(s[0] + 20, s[1] + 10, {steps:3});
  };
  await check("saving during a pan inside a move waits, and Escape takes the move back", async () => {
    await panInMove();
    await key("ControlOrMeta+s", 400); assert.match(await status(), /Saving when the move ends/);
    assert.equal(await page.evaluate(() => { let ran = false; WaffleNavHost.afterWorkspaceGesture(() => { ran = true; }); return ran; }), false, "nothing reads the half-done move");
    await page.mouse.up({button:"middle"}); await key("Escape", 400); assert.equal(await point("v"), "[50,30]");
  });
  await check("a refresh during a pan inside a move keeps what the other window did", async () => {
    await panInMove(); await refresh([{id:"j2", value:"OTHER"}, {id:"v", x:50, y:30}], true);  // (the other window never saw the half-done move) await wait(150);
    const now = () => page.evaluate(() => WaffleNavHost.doc().items.find(i => i.id === "j2").value);
    assert.equal(await now(), "OTHER"); await page.mouse.up({button:"middle"}); await key("Escape", 150); assert.equal(await now(), "OTHER");
  });
  for (const end of ["Escape", "drop"]) await check("a script's edit during a drag waits for the " + end + " and is kept", async () => {
    await page.evaluate(() => WaffleLazy.need("WaffleExtensions")); await setup([...BOARD, VIA], ["v"]); const depth = await steps();
    await move([50, 30]); await page.mouse.down(); await move([47, 28]); await move([44, 27]);
    await page.evaluate(() => { globalThis.__script = WaffleExtensions.runScript('return await api.transaction("Value", tx => { tx.update("j2", {value:"EDITED"}); });').catch(e => ({error:e.message})); }); await wait(500);
    const value = () => page.evaluate(() => WaffleNavHost.doc().items.find(i => i.id === "j2").value);
    assert.equal(await value(), "C", "it waits"); if (end === "Escape") await key("Escape"); await page.mouse.up(); await wait(400);
    assert.equal(await value(), "EDITED", JSON.stringify(await page.evaluate(() => __script)));
    assert.equal(await point("v") === "[50,30]", end === "Escape"); assert.equal(await steps(), depth + (end === "drop" ? 2 : 1));
  });

  // ------------------------------------------------------------ an object on the cursor
  for (const kind of ["pcb", "schematic"]) await check(kind + ": G while placing keeps the object on the cursor", async () => {
    await setup(kind === "pcb" ? [VIA] : [part("a", "J1", 20, 20)], [kind === "pcb" ? "v" : "a"], kind); await act("duplicate", 200); await move([25, 25]);
    await key("g", 200); assert.equal(await tool(), "paste", await status()); await page.evaluate(() => document.querySelectorAll("dialog[open]").forEach(d => d.close())); await key("Escape"); await act("select");
  });
  await check("undo after placing two parts in a row takes back the second", async () => {
    await setup([], [], "schematic"); await page.evaluate(() => { const h = WaffleNavHost; h.placeDef(h.project().library[0], "schematic"); }); await wait(300);
    await click([15, 15]); await click([25, 15]); assert.equal(await size(), 2, "control: two are placed"); await undo(); assert.equal(await size(), 1);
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
    "add-bend-line":[L2, 1], "add-stiffener":[L3, 1, "Enter"], "split-region":[[[30, -2], [30, 42]], 1, "Enter"], "room-rect":[L2.with(1, [15, 30]), 1], "pcb-pour-cutout":[L3, 1, "Enter"], via:[L2.slice(0, 1), 1]};
  for (const [a, [points, made, end]] of Object.entries(TYPED)) await check("typed coordinates: " + a, async () => {
    await setup([VIA]); await act(a, 150); await move([40, 5]);
    await typed(points); if (end) { await page.evaluate(() => WaffleNavHost.canvas().focus()); await key(end, 150); }
    assert.equal(await size(), 1 + made, await status());
  });
  await check("typed coordinates: a route", async () => {
    await setup(BOARD); await act("route", 150); await typed([[10, 10], [20, 10], [24, 16]]); assert.ok(await live()); await act("select"); assert.equal(await size(), BOARD.length + 1);
  });
  // A board split at x = 20 and 40; the middle region is flex on the inner layers, with a bend line and a stiffener.
  const flexBoard = async () => {
    await setup([track("t", "A", [[5, 10], [12, 10]])]); await act("view-2d");
    await inPage(async () => {
      const h = WaffleNavHost, S = WaffleStackup; await WaffleLazy.need("WaffleRigidFlex");
      h.edit(() => {
        const d = h.doc(), s = S.preset(4), RF = WaffleRigidFlex; delete s.derived; for (const l of s.layers) if (l.type === "Plane") l.type = "Signal";
        s.substacks = [{id:"flex", name:"Flex", flex:true, layers:S.flexLayers(["Inner 1", "Inner 2"], s.layers.filter(S.isCopper))}]; d.stackup = JSON.parse(JSON.stringify(s));
        RF.splitRegion(d, {a:[20, 0], b:[20, 40]}); RF.splitRegion(d, {a:[40, 0], b:[40, 40]}); RF.assignStack(d, RF.regionAt(d, [30, 10]).id, "flex");
        RF.addBend(d, {a:[30, 0], b:[30, 40]}); RF.addStiffener(d, {side:"Bottom", material:"FR-4", thickness:.2, points:[[44, 5], [56, 5], [56, 35], [44, 35]]});
      });
    });
  };
  const flex = () => page.evaluate(() => { const s = WaffleNavHost.doc().stackup; return {bends:s.bends.map(b => [b.a, b.b, b.angle]), stiffeners:s.stiffeners.map(x => x.points[0])}; });
  const planning = async () => { await act("view-planning"); await page.waitForFunction(() => WaffleStackup.isPlanning() && globalThis.WaffleCanvasInput); await inPage(() => { WaffleWorkbench.revealPanel("properties"); }); await wait(50); };
  const shown = () => page.evaluate(() => document.querySelector("#inspector .pcbdraw-tool h3")?.textContent || "");
  const drag = async (a, b) => { await move(a); await page.mouse.down(); await move(b); await page.mouse.up(); await wait(100); };
  await check("board planning: a bend line is selected, moved, edited and deleted on the board, one undo step each", async () => {
    await flexBoard(); await click([30, 15]); assert.equal(await shown(), "", "outside board planning a bend line takes no clicks");
    await planning(); const start = await steps();
    await click([30, 15]); assert.equal(await shown(), "Bend line");
    await drag([30, 15], [33, 15]); assert.deepEqual((await flex()).bends, [[[33, 0], [33, 40], 90]]);
    await click([33, 15]); await page.locator('#inspector [data-planned="Angle (°)"]').fill("45"); await key("Tab");
    assert.equal((await flex()).bends[0][2], 45); assert.equal(await page.evaluate(() => document.activeElement.dataset.planned), "Inside radius", "Tab goes to the next field");
    await page.locator('#inspector [data-planned="Angle (°)"]').fill("400"); await key("Enter");
    assert.equal((await flex()).bends[0][2], 45); assert.match(await status(), /the angle must be from -180° to 180°/);
    assert.equal(await page.locator('#inspector [data-planned="Angle (°)"]').inputValue(), "45", "a refused value goes back");
    await click([33, 15]); await key("Delete"); assert.equal((await flex()).bends.length, 0); assert.equal(await shown(), ""); assert.equal(await steps(), start + 3);
    for (const was of [[[[33, 0], [33, 40], 45]], [[[33, 0], [33, 40], 90]], [[[30, 0], [30, 40], 90]]]) { await undo(); assert.deepEqual((await flex()).bends, was); }
  });
  await check("board planning: a stiffener is reshaped and deleted, and other objects still take clicks", async () => {
    await flexBoard(); await planning();
    await click([44, 20]); assert.equal(await shown(), "Stiffener");
    await drag([44, 5], [43, 4]); assert.deepEqual((await flex()).stiffeners, [[43, 4]]);
    await click([8, 10]); assert.deepEqual(await page.evaluate(() => WaffleNavHost.selection()), ["t"]); assert.equal(await shown(), "");
    await click([56, 20]); assert.equal(await shown(), "Stiffener"); await key("Escape"); assert.equal(await shown(), "");
    await click([56, 20]); await act("view-2d"); assert.equal(await shown(), "", "2D layout mode ends the selection");
    await planning(); await click([56, 20]); await key("Backspace"); assert.deepEqual((await flex()).stiffeners, []);
  });
  const board = () => page.evaluate(() => { const d = WaffleNavHost.doc(), R = WaffleRigidFlex.regionsResolved(d), r = p => p.map(v => Math.round(v * 1e4) / 1e4);
    return {tiles:R.coverage.ok, regions:R.regions.map(g => [g.name, g.stack, Math.round(g.area * 100) / 100, g.fixed]).sort((a, b) => a[0] < b[0] ? -1 : 1), splits:WaffleRigidFlex.splitLines(R).map(l => l.points.map(r).sort((a, b) => a[1] - b[1])).sort((a, b) => a[0][0] - b[0][0]),
      bends:R.bends.map(b => [r(b.a), r(b.b)]), stiffeners:R.stiffeners.filter(s => s.region == null).map(s => r(s.points[0]))}; });
  await check("board planning: a split line and its ends are moved, and a region is named, given a substack, kept flat and deleted, one undo step each", async () => {
    await flexBoard(); await planning(); const start = await steps(), was = await board(), stays = [was];
    const step = async () => { stays.push(await board()); assert.equal(await steps(), start + stays.length - 1); assert.ok(stays.at(-1).tiles, "the regions cover the board"); return stays.at(-1); };
    assert.deepEqual(was.splits, [[[20, 0], [20, 40]], [[40, 0], [40, 40]]]);
    // A line that was not selected moves at once.
    await drag([20, 30], [16, 32]); assert.equal(await shown(), "Split line"); assert.deepEqual((await step()).splits[0], [[16, 0], [16, 40]]);
    await drag([16, 0], [18, 0]); assert.deepEqual((await step()).splits[0], [[18, 0], [16, 40]]);
    // Past the other line there is no room for the region between them.
    await drag([40, 30], [10, 30]); assert.match(await status(), /no room for|not cross/); assert.equal(await steps(), start + 2);
    // Inside a region a click selects it; the part of the press that drags is still a selection box.
    await click([10, 25]); assert.equal(await shown(), "Board region");
    await page.locator('#inspector [data-planned="Name"]').fill("Head"); await key("Enter"); assert.ok((await step()).regions.some(g => g[0] === "Head"));
    await click([10, 25]); await page.locator('#inspector [data-planned="Stays flat"]').click(); await wait(100); assert.ok((await step()).regions.find(g => g[0] === "Head")[3]);
    await page.locator('#inspector [data-planned="Substack"]').evaluate(e => { const s = e.matches("select") ? e : e.querySelector("select"); s.value = "flex"; s.dispatchEvent(new Event("change", {bubbles:true})); }); await wait(100);
    assert.equal((await step()).regions.find(g => g[0] === "Head")[1], "flex");
    await click([10, 25]); await key("Delete"); assert.match(await status(), /^Head deleted\. Its area is now part of /); assert.equal((await step()).regions.length, 2);
    await click([40, 30]); await key("Delete"); assert.match(await status(), /^Split line deleted\. .+ is now part of /); assert.equal((await step()).regions.length, 1);
    await click([10, 25]); await key("Delete"); assert.match(await status(), /at least one region/); assert.equal(await steps(), start + stays.length - 1);
    for (const old of stays.slice(0, -1).reverse()) { await undo(); assert.deepEqual(await board(), old); }
  });
  await check("board planning: bend lines, stiffeners and split lines move as wholes, by the pointer and by nudging, alone and together", async () => {
    await flexBoard(); await planning(); const start = await steps(), was = await board(), grid = await page.evaluate(() => WaffleNavHost.doc().grid);
    await drag([30, 15], [32, 18]); assert.equal(await shown(), "Bend line"); assert.deepEqual((await board()).bends, [[[32, 0], [32, 40]]], "an unselected bend line moves at once"); await undo();
    await drag([44, 20], [46, 22]); assert.equal(await shown(), "Stiffener"); assert.deepEqual((await board()).stiffeners, [[46, 7]]); await undo();
    await click([44, 20]); await drag([50, 20], [49, 21]); assert.deepEqual((await board()).stiffeners, [[43, 6]], "a selected stiffener moves by its inside"); await undo();
    await click([44, 20]); await key("ControlOrMeta+ArrowRight"); assert.deepEqual((await board()).stiffeners, [[44 + grid, 5]]); assert.equal(await shown(), "Stiffener", "it stays selected"); await key("ControlOrMeta+ArrowLeft"); assert.deepEqual(await board(), was);
    assert.equal(await steps(), start + 2); await undo(); await undo();
    // Shift adds; all go in one step.
    await click([30, 15]); await page.keyboard.down("Shift"); await click([44, 20]); await click([20, 30]); await page.keyboard.up("Shift"); assert.equal(await shown(), "3 planning objects");
    await drag([44, 20], [45, 20]); assert.deepEqual(await board().then(b => [b.bends, b.stiffeners, b.splits[0]]), [[[[31, 0], [31, 40]]], [[45, 5]], [[21, 0], [21, 40]]]); assert.equal(await steps(), start + 1); await undo(); assert.deepEqual(await board(), was);
    // A box takes what lies inside it; Select all takes every one; Delete takes them out in one step.
    await drag([42, 2], [58, 38]); assert.equal(await shown(), "Stiffener");
    await key("ControlOrMeta+a"); assert.equal(await shown(), "4 planning objects"); await key("ControlOrMeta+ArrowRight"); assert.deepEqual((await board()).splits, [[[20 + grid, 0], [20 + grid, 40]], [[40 + grid, 0], [40 + grid, 40]]]); await undo();
    await key("ControlOrMeta+a"); await key("Delete"); assert.deepEqual(await board().then(b => [b.bends, b.stiffeners, b.splits, b.regions.length]), [[], [], [], 1]); assert.equal(await steps(), start + 1); await undo(); assert.deepEqual(await board(), was);
    // One that cannot move keeps all of them where they are.
    await key("ControlOrMeta+a"); await drag([30, 15], [55, 15]); assert.deepEqual(await board(), was); assert.equal(await steps(), start); assert.equal(await shown(), "4 planning objects");
    // With something selected the arrow keys step the cursor, and Enter takes what lies there.
    await key("ControlOrMeta+a"); await move([30, 15]); await key("ArrowRight"); await key("ArrowLeft"); await key("Enter"); assert.equal(await shown(), "Bend line"); await key("Escape");
    // The board's objects are still taken where there are no others, and in the 2D view all commands act on them.
    await drag([3, 8], [14, 12]); assert.deepEqual(await page.evaluate(() => WaffleNavHost.selection()), ["t"]);
    await act("view-2d"); await key("ControlOrMeta+a"); assert.deepEqual(await page.evaluate(() => WaffleNavHost.selection()), ["t"]); await key("ControlOrMeta+ArrowRight"); assert.deepEqual(await board(), was);
  });
  await check("the 2D view shows split lines, bend lines and stiffeners, and View configuration hides them", async () => {
    await flexBoard(); await click([57, 38]); await wait(150);
    const drawn = () => page.evaluate(() => { const seen = [], RF = WaffleRigidFlex, h = WaffleNavHost, ctx = new Proxy({}, {get:(_, k) => k === "canvas" ? {} : (...a) => { if (k === "moveTo") seen.push(a); return {width:1}; }, set:() => true});
      h.redraw(); return new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => { const c = h.canvas(), v = h.view(), g = c.getContext("2d"), at = p => { const s = v.worldToScreen(p), k = c.width / c.clientWidth, d = g?.getImageData(Math.round(s[0] * k) - 3, Math.round(s[1] * k), 7, 1).data; return d ? Math.max(...[0, 1, 2, 3, 4, 5, 6].map(i => d[4 * i] + d[4 * i + 1] + d[4 * i + 2])) : -1; };
        done([at([20, 13.3]), at([44, 13.3])]); }))); });
    const on = await drawn(); await act("view-config", 300); await page.getByRole("tab", {name:"View options"}).click();
    await page.getByRole("button", {name:"Hide regions and bends"}).click(); await wait(200); const off = await drawn();
    assert.ok(on[0] > off[0] + 100, "the split line shows: " + on + " / " + off); await page.getByRole("button", {name:"Show regions and bends"}).click(); await wait(200); assert.ok((await drawn())[0] > off[0] + 100); await act("view-config"); await page.evaluate(() => document.querySelector(".vc-panel").remove());
  });
  await check("board planning: the right-click menu acts on the bend line under the mouse", async () => {
    await flexBoard(); await planning(); await click([30, 15], {button:"right"});
    const menu = page.locator(".nav-menu"); await menu.getByText("Layer stack manager…").waitFor({timeout:4000});
    assert.equal(await page.locator(".nav-menu-head").first().textContent(), "Bend 1");
    await menu.locator("button", {hasText:"Delete"}).click(); await wait(150); assert.equal((await flex()).bends.length, 0);
    await click([10, 25], {button:"right"}); await menu.getByText("Layer stack manager…").waitFor({timeout:4000}); assert.equal(await shown(), "Board region"); await key("Escape");
    await click([8, 10], {button:"right"}); await wait(100); assert.deepEqual(await page.evaluate(() => WaffleNavHost.selection()), ["t"], "an object of the board comes before the region around it"); await key("Escape");
  });
  await check("the right-click menu acts on the drawing object under the mouse, before any touch or pen", async () => {
    await setup([VIA]);
    await inPage(async () => {
      await WaffleLazy.need("WaffleDrawingUI"); const h = WaffleNavHost, d = WaffleDrawing.create(h.project(), {board:h.currentId(), name:"Sheet"});
      if (!h.project().documents.includes(d)) h.edit(() => h.project().documents.push(d)); h.selectDocument(d.id); h.view().fit(h.doc(), h.defs(), "document"); h.redraw();
    });
    await wait(600);
    const p = await inPage(() => { const v = WaffleNavHost.view(), c = WaffleNavHost.canvas(); for (let y = 20; y < c.clientHeight; y += 15) for (let x = 20; x < c.clientWidth; x += 15) { const w = v.screenToWorld([x, y]); if (WaffleNavHost.toolAt(w, v.scale())?.pick) return w; } });
    await click(p, {button:"right"}); await page.locator(".nav-menu button", {hasText:"Zoom to selected object"}).waitFor({timeout:4000}); await key("Escape");
  });
  await check("a route stopped by a board region names the region and the layer it lacks", async () => {
    await flexBoard(); await act("route", 300); await click([12, 10]); await move([35, 10]); await wait(200);
    assert.match(await status(), /^Blocked · Layer Top does not exist in board region [^ ]+ · /);
    await move([15, 12]); await wait(100); assert.doesNotMatch(await status(), /does not exist/);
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
    assert.notEqual(await point("v"), "[50,30]"); assert.match(await status(), /2 tracks left behind/);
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
  for (const [name, leave, kept] of [["Select", () => act("select"), 1], ["Linear dimension", () => act("drawing-dim-linear"), 1], ["Line again", () => act("drawing-line"), 1], ["Escape", () => key("Escape"), 1], ["another document", () => other(), 1]])
    await check("drawing document: " + name + " places the line", async () => {
      const P = await drawing(), n = await size(); for (const p of P.slice(0, 2)) await click(p);
      await leave(); await wait(60); assert.equal(await size(), n + kept, await status()); if (!/Line|Linear/.test(name)) assert.equal(await live(), false);
    });

  // ------------------------------------------------------------ one grouped change is one change
  // steps: undo steps; edits and refills: what the editor announced; then one undo puts back all of it and nothing else.
  const GROUP = [part("j1", "J1", 10, 10), part("j2", "J2", 22, 10), VIA], DRAG = async (from, to) => { await move(from); await page.mouse.down(); await move([from[0] + 2, from[1] + 2]); await move(to); await page.mouse.up(); };
  const FILLED = {id:"pour", kind:"polygon", layer:"Top", net:"GND", points:[[2, 2], [58, 2], [58, 38], [2, 38]], closed:true, clearance:.2};
  const TUNED = track("long", "A", [[5, 30], [45, 30]]);
  const CHANGES = {
    ...Object.fromEntries(["single", "pair", "bus"].map(op => [op, [BOARD, async () => {
      if (op === "bus") { await page.evaluate(() => WaffleNavHost.select(["s0", "s1", "s2"], "s0")); await act("route-bus", 150); await page.waitForFunction(() => !!WaffleNavHost.routeSessionNow()); }
      else { await act(op === "pair" ? "route-diffpair" : "route", 150); await click([10, op === "pair" ? 11.27 : 10]); }
      const y = {single:10, pair:11.27, bus:15.08}[op]; await click([20, y]); await click([24, y + 6]); await move([30, y + 6]); await key("Escape", 150); }]])),
    "length tuning":[[TUNED], async () => { await act("length-tune", 300); await click([15, 30]); await key("Tab", 250);
      const p = page.getByRole("dialog", {name:"Length tuning properties"}); await p.getByLabel("Target length", {exact:true}).fill("44"); await p.getByRole("button", {name:"Apply"}).click(); await wait(100);
      await move([25, 32]); await move([40, 32]); await click([40, 32]); }],
    outline:[[VIA], async () => { await act("pcb-region", 150); for (const p of L3) await click(p); await key("Escape", 150); }],
    "vertex drag":[[REGION, VIA], async () => { await page.evaluate(() => WaffleNavHost.select(["g"], "g")); await wait(80); await DRAG([30, 25], [35, 30]); }],
    "group drag":[GROUP, async () => { await page.evaluate(() => WaffleNavHost.select(["j1", "j2", "v"], "v")); await wait(60); await DRAG([50, 30], [46, 26]); }],
    "paste of three":[GROUP, async () => { await page.evaluate(() => WaffleNavHost.select(["j1", "j2", "v"], "v")); await act("duplicate", 250); await move([30, 25]); await click([31, 26]); }]
  };
  const content = () => page.evaluate(() => JSON.stringify(WaffleNavHost.project().documents.map(d => [d.items.map(i => { const {pouredAt, copperBasis, ...rest} = i; return rest; }), d.lengthTuning?.meanders?.length || 0])));
  const quiet = async () => { let last, same = 0; for (let k = 0; k < 100 && same < 6; k++) { await wait(80); const s = await page.evaluate(() => { const h = WaffleNavHost; return JSON.stringify([__announced, h.doc().kind === "pcb" && WafflePolygonPour.stale(h.doc(), h.defs()).length]); }); same = s === last ? same + 1 : 0; last = s; } };
  const counted = async run => { await page.evaluate(() => { __announced.length = 0; }); await run(); await quiet(); const all = await page.evaluate(() => [...__announced]); return {edits:all.filter(e => e === "edit").length, refills:all.filter(e => e === "pours").length, all}; };
  await page.evaluate(() => { globalThis.__announced = []; WaffleNavHost.on("change", d => __announced.push(d?.source || "edit")); });
  for (const [name, [items, run]] of Object.entries(CHANGES)) for (const command of ["single", "pair", "bus", "outline"].includes(name) ? [false, true] : [false]) await check("one change: " + name + (command ? ", ended by a command" : ""), async () => {
    const from = command ? [...items, track("old", "B", [[5, 35], [15, 35]])] : items;
    await setup([...from, FILLED]); await act("repour", 500); await quiet();
    await page.evaluate(() => { const h = WaffleNavHost, i = h.doc().items.find(i => i.id === "pour"); h.edit(() => { i.name = "Earlier"; }, undefined, [i]); }); await quiet();
    const before = await content(), depth = await steps();
    if (command) {
      const c = await counted(async () => { const press = page.keyboard.press; page.keyboard.press = k => k === "Escape" ? act("unroute-all", 300) : press.call(page.keyboard, k); try { await run(); } finally { page.keyboard.press = press; } });
      assert.equal(await steps(), depth + 2, "the operation's step, then the command's"); assert.equal(c.edits, 2, c.all.join());
      await undo(); await quiet(); const mid = await content(); assert.notEqual(mid, before, "the operation is still there"); await undo(); await quiet(); assert.equal(await content(), before); return;
    }
    const c = await counted(run);
    assert.notEqual(await content(), before, "control: it changed the board; " + await status()); assert.equal(await steps(), depth + 1, "undo steps");
    assert.equal(c.edits, 1, "announcements " + c.all.join()); assert.ok(c.refills <= 1, "refills " + c.all.join());
    await undo(); await quiet(); assert.equal(await content(), before, "one undo takes back all of it and nothing else"); assert.equal(await steps(), depth);
  });
  await check("drawing document: typed coordinates", async () => {
    const P = await drawing(), n = await lines(); await typed(P.slice(0, 2)); await page.evaluate(() => WaffleNavHost.canvas().focus()); await key("Enter", 120); assert.equal(await lines(), n + 1);
  });

  // ------------------------------------------------------------ one Escape, one thing (editor.js liveTools)
  // Each module's own drag: set up, where it starts and ends, and what the drop would have changed.
  const selected = () => inPage(() => WaffleNavHost.selection().join());
  const press = async (from, to) => { await move(from); await page.mouse.down(); await move([(from[0] + to[0]) / 2, (from[1] + to[1]) / 2]); await move(to); };
  const canvasPoint = p => inPage(p => { const b = WaffleNavHost.canvas().getBoundingClientRect(); return WaffleNavHost.view().screenToWorld([p[0] - b.left, p[1] - b.top]); }, p);
  const design = () => inPage(() => JSON.stringify(WaffleNavHost.project().documents.map(d => [d.items, d.rooms, d.panel, d.drawing, d.outline, d.boardShape, d.stackup])));
  const PAIR = [part("j1", "J1", 20, 15), part("j2", "J2", 40, 15), VIA];
  async function roomDrag() {
    await setup(PAIR);
    await inPage(() => { const h = WaffleNavHost, d = h.doc(); h.edit(() => WaffleRooms.add(d, {points:[[15, 10], [28, 10], [28, 30], [15, 30]], name:"Power"}), undefined, [{doc:d, items:[], fields:true}]); h.redraw(); });
    await wait(80);
    const b = await inPage(() => WaffleRooms.bbox(WaffleNavHost.doc().rooms[0].points)), c = await at([b[0], b[1]]);
    const from = await canvasPoint([c[0] + 12, c[1] - 8]);
    return [from, [from[0] + 6, from[1] + 6]];
  }
  async function groupDrag() {                       // (a part that still waits beside the board)
    await setup([part("j1", "J1", 10, 42), ...PAIR.slice(1)]);
    await inPage(() => { const h = WaffleNavHost, d = h.doc(); h.edit(() => { d.sync = {...d.sync, clusters:[{name:"Power", ids:["j1"]}]}; }, undefined, [{doc:d, items:[], fields:true}]); h.redraw(); });
    await wait(150);
    // The tab sits above the group's top left corner, wherever its artwork puts that.
    const box = await inPage(() => { const h = WaffleNavHost, i = h.doc().items.find(i => i.id === "j1"), g = Waffle.placedFootprint(h.defs(), i, h.doc()), b = Waffle.bounds(Waffle.symbolPoints(g).map(p => Waffle.world(p, i))); return b; });
    const c = await at([box[0] - 1.2, box[1] - 1.2]), from = await canvasPoint([c[0] + 6, c[1] - 11]);
    return [from, [from[0] + 6, from[1] + 6]];
  }
  async function panelDrag() {
    await setup(PAIR);
    await inPage(() => { const h = WaffleNavHost, p = h.project(), d = WafflePanel.create(p, {board:p.documents.find(d => d.kind === "pcb").id, cols:2, rows:2}); h.edit(() => { if (!p.documents.includes(d)) p.documents.push(d); }, undefined, [{doc:d, items:[], fields:true}]); h.selectDocument(d.id); });
    await wait(300); await act("fit", 400);
    const from = await inPage(() => { const h = WaffleNavHost; return WafflePanelUI.handles(WafflePanel.layout(h.project(), h.doc())).find(g => g.kind === "gapx").at; });
    return [from, [from[0] + 8, from[1]]];
  }
  async function sheetDrag() {
    const P = await drawing(); for (const p of P.slice(0, 2)) await click(p); await key("Enter", 150); await act("select");
    const from = [(P[0][0] + P[1][0]) / 2, P[0][1]];
    return [from, [from[0] + 20, from[1] - 20]];
  }
  const regionDrag = (from, to) => async () => { await setup([REGION, VIA], ["g"]); await wait(80); return [from, to]; };
  async function lineDrag() {
    await flexBoard(); await inPage(v => { const h = WaffleNavHost; h.edit(() => h.doc().items.push(v)); }, VIA); await planning(); return [[30, 15], [34, 15]];
  }
  async function boardDrag() { await setup([VIA]); await act("board-edit-vertices", 200); return [[60, 40], [56, 37]]; }
  async function cornerDrag() { await roomDrag(); await act("room-edit-vertices", 200); await click([20, 25]); return [[28, 30], [33, 33]]; }
  async function meanderDrag() {
    await setup([TUNED, VIA]);
    const from = await inPage(async () => {
      await WaffleLazy.need("WaffleLengthUI");
      const h = WaffleNavHost, d = h.doc(), s = WaffleLength.begin(d, h.defs(), {trackId:"long", at:[15, 30], target:46, amplitude:1.5, gap:.4}); s.move([25, 32]);
      const plan = s.commit(), touched = WaffleLength.touchedOf(d, plan); h.edit(() => WaffleLength.applyPlan(d, plan, touched), undefined, WaffleLength.planHint(d, touched));
      const def = WaffleLength.meanders(h.doc())[0]; h.select(WaffleLength.meanderItems(h.doc(), def).map(i => i.id));
      return WaffleLength.meanderGrips(h.doc(), def.id).handles.find(g => g.name === "amplitude").at;
    });
    await wait(150); return [from, [from[0], from[1] + Math.sign(from[1] - 30) * 4]];
  }
  await check("length tuning: a placed meander taken up again keeps its length until the pointer moves", async () => {
    const tuned = () => page.evaluate(() => WaffleLength.meanders(WaffleNavHost.doc()).map(m => [WaffleLength.netLength(WaffleNavHost.doc(), WaffleNavHost.defs(), "A").length.toFixed(2), m.params.amplitude]));
    const apply = async () => { await key("Tab", 250); await page.getByRole("dialog", {name:"Length tuning properties"}).getByRole("button", {name:"Apply"}).click(); await wait(100); };
    for (const command of [false, true]) for (const [how, change, end, amplitude] of [["a key", () => key("."), () => key("Enter"), 1.6], ["the dialog", apply, () => key("Enter"), 1.5],
      ["a second click", () => {}, async () => { await page.mouse.down(); await page.mouse.up(); await wait(50); }, 1.5]]) {
      await meanderDrag(); const was = await tuned(); assert.deepEqual(was, [["46.00", 1.5]], "control");
      await move([16, 30]); if (command) await act("meander-retune"); else { await act("length-tune", 200); await click([16, 30]); }
      assert.ok(await live(), "control: " + await status()); await change(); await end();
      assert.equal(await live(), false); assert.deepEqual(await tuned(), [["46.00", amplitude]], (command ? "command, " : "click, ") + how);
    }
  });
  await check("length tuning: a meander taken up again stays where it is when Enter finds no pointer on the canvas", async () => {
    const window = () => inPage(() => { const h = WaffleNavHost, d = h.doc(); return WaffleLength.meanders(d).map(m => { const x = WaffleLength.meanderItems(d, m).flatMap(i => i.points || []).filter(p => Math.abs(p[1] - 30) > .01).map(p => p[0]); return [m.params, Math.min(...x), Math.max(...x)]; }); });
    const retune = () => page.getByRole("button", {name:"Retune…"}).click(), out = () => page.mouse.move(1430, 500);
    const apply = submit => async () => {
      await act("length-tune", 200); await click([18, 30]); await key("Tab", 250); const d = page.getByRole("dialog", {name:"Length tuning properties"});
      if (submit) { await out(); await d.getByLabel("Target length", {exact:true}).press("Enter"); } else await d.getByRole("button", {name:"Apply"}).click();
      await d.waitFor({state:"hidden"}); await inPage(() => WaffleNavHost.canvas().focus());
    };
    const ROUTES = {"Properties":retune, "the context menu":async () => { await click([18, 30], {button:"right"}); await page.getByRole("menuitem", {name:/^Retune/}).click(); },
      "Apply with the mouse":apply(false), "Apply with Enter":apply(true), "the command":async () => { await out(); await act("meander-retune"); }};
    const begin = async (cx, route) => { await meanderDrag(); await inPage(cx => { const v = WaffleNavHost.view(); v.restoreCamera({...v.camera(), cx, cy:30}); WaffleNavHost.redraw(); }, cx); await wait(80); const was = await window(); await route(); assert.ok(await live(), "control: " + await status()); return was; };
    for (const cx of [15, 10]) for (const [name, route] of Object.entries(ROUTES)) {
      const was = await begin(cx, route); await out(); await wait(50); assert.equal(await inPage(() => WaffleNavHost.pointer()), null, "control"); await key("Enter");
      assert.equal(await live(), false, name); assert.deepEqual(await window(), was, name + ", the view's middle at x=" + cx);
    }
    const ENDS = {"a click elsewhere":() => click([10, 32]), "the keyboard's cursor":async () => { for (let k = 0; k < 4; k++) await key("ArrowRight", 30); await key("Enter"); }};
    for (const [name, end] of Object.entries(ENDS)) { const was = await begin(8, ROUTES["the command"]); await end(); assert.equal(await live(), false, name); assert.notDeepEqual(await window(), was, name + " is followed"); }
    const was = await begin(15, ROUTES["the command"]); await click([10, 32], {button:"right"}); assert.equal(await live(), false); assert.deepEqual(await window(), was, "a right click cancels");
  });
  await check("length tuning: the readout and the manager's typed lengths follow a change of the board's unit", async () => {
    await meanderDrag(); await act("meander-retune"); await move([17, 30]);
    const gauge = () => inPage(() => WaffleLengthUI.tuning().overlay.gauge.text), [mm, mil] = [await gauge(), (await act("toggle-units"), await gauge())];
    assert.match(mm, /46\.\d+ mm/); assert.match(mil, /181\d(\.\d+)? mil/);
    await key("Escape"); await setup([TUNED, VIA]);
    await inPage(() => { const h = WaffleNavHost, d = h.doc(); h.edit(() => { d.lengthTuning = {...d.lengthTuning, groups:[{name:"G", target:46, members:["A"]}]}; }); });
    await act("length", 400); await act("toggle-units");
    const d = page.getByRole("dialog", {name:"Length tuning", exact:true}); await d.getByRole("button", {name:"Auto-tune all"}).click(); await wait(300);
    assert.deepEqual(await inPage(() => WaffleLength.meanders(WaffleNavHost.doc()).map(m => [m.params.amplitude, m.params.gap])), [[1, .3]], await d.innerText());
    await key("Escape");
  });
  await check("the meander commands leave a wire on a sheet alone", async () => {
    await OPS.wire.start(true); const before = await held(), depth = await steps(), said = await status();
    for (const a of ["meander-retune", "meander-regenerate", "meander-remove"]) { await act(a); assert.ok(await live(), a); assert.deepEqual([await held(), await steps(), await status()], [before, depth, said], a); }
  });
  const DRAGS = {"room tab":roomDrag, "meander's handle":meanderDrag, "part group":groupDrag, "panel spacing":panelDrag, "drawing object":sheetDrag,
    "shape's corner":regionDrag([30, 25], [35, 30]), "shape's edge":regionDrag([30, 14], [35, 14]), "bend line":lineDrag, "board corner":boardDrag, "room's corner":cornerDrag};
  await inPage(() => WaffleLazy.need(["WaffleSyncStatus", "WafflePanel", "WafflePanelUI", "WaffleLasso", "WaffleReviewAnnotate", "WaffleDRCInspector", "WaffleDRCView", "WaffleAdaptive", "WaffleAdaptiveSensors", "WaffleUIKit", "WafflePinSwap", "WaffleBusRoute"].filter(n => WaffleLazy.modules().includes(n))));
  // Dispatched on the canvas, as a browser takes the pointer away; the mouse button is let go after it.
  const lose = type => inPage(type => { const c = WaffleNavHost.canvas(); c.dispatchEvent(new PointerEvent(type, {bubbles:true, pointerId:1, pointerType:"mouse"})); }, type);
  const CANCELS = {Escape:() => key("Escape"), Undo:undo, "a cancelled pointer":() => lose("pointercancel"), "a lost pointer":() => lose("lostpointercapture"), Delete:() => key("Delete")};
  for (const [name, start] of Object.entries(DRAGS)) {
    await check("escape: a drag of a " + name + " lands when it is not cancelled", async () => {
      const [from, to] = await start(), before = await design(), depth = await steps(); await press(from, to); assert.ok(await live(), "a drag is work under way");
      await page.mouse.up(); await wait(120); assert.notEqual(await design(), before, "control: the drop changes the design"); assert.equal(await steps(), depth + 1, "one undo step");
      await undo(); await wait(120); assert.equal(await design(), before, "one undo takes it back");
    });
    for (const [how, cancel] of Object.entries(CANCELS)) {
      await check("escape: " + how + " cancels a drag of a " + name, async () => {
        const [from, to] = await start(), before = await design(), depth = await steps(); await press(from, to);
        await cancel(); assert.equal(await live(), false, "the drag has ended");
        await move(from); await move(to); await page.mouse.up(); await wait(120);
        assert.equal(await design(), before, "nothing changed"); assert.equal(await steps(), depth, "no undo step");
      });
    }
  }
  // Who gets the press, and what the shell does for every such drag (editor.js holdPress).
  const tries = async ([from, to]) => { const before = await design(); await press(from, to); const begun = await live(); await page.mouse.up(); await wait(120); return [begun, await design() !== before]; };
  for (const [name, start] of Object.entries(DRAGS)) {
    await check("press: a slip of the hand on a " + name + " moves nothing", async () => {
      const [from] = await start(), depth = await steps();   // (seen from so far that 2 px is more than a grid step)
      const [x, y] = await at(from); if (!/panel|drawing/.test(name)) { await inPage(([x, y]) => { const h = WaffleNavHost, v = h.view(), b = h.canvas().getBoundingClientRect(); v.zoom(1 / 6, [x - b.left, y - b.top]); h.redraw(); }, [x, y]); await wait(120); }
      const before = await design();
      await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + 2, y + 2); await page.mouse.up(); await wait(120);
      assert.equal(await live(), false); assert.equal(await design(), before); assert.equal(await steps(), depth, "no undo step");
    });
    await check("press: a design that takes no edit keeps its " + name + ", and says why", async () => {
      const points = await start();
      await inPage(() => { globalThis.__collab = globalThis.WaffleKernelHost.provide("collab", {guardDocument: () => "Someone else edits this.", isDocumentBlocked: () => true, lockingActive: () => true}); });
      try { assert.deepEqual(await tries(points), [false, false]); assert.match(await status(), /Someone else edits this/); }
      finally { await inPage(() => { globalThis.WaffleKernelHost.provide("collab", __collab); }); }
    });
    await check("press: with Pan, a drag that starts on a " + name + " moves the view", async () => {
      const points = await start(), camera = () => inPage(() => JSON.stringify(WaffleNavHost.view().camera())), before = await design(); await act("pan");
      const view = await camera(); await press(...points); await page.mouse.up(); await wait(120);
      assert.equal(await design(), before); assert.notEqual(await camera(), view); await act("select");
    });
    await check("press: the coordinates follow a drag of a " + name, async () => {
      const [from, to] = await start(); await press(from, to); const p = await inPage(() => WaffleNavHost.pointer()); await key("Escape"); await page.mouse.up();
      assert.ok(Math.hypot(p[0] - to[0], p[1] - to[1]) < 1, p + " is not " + to);
    });
  }
  for (const [name, start] of [["room tab", roomDrag], ["part group", groupDrag]]) for (const [what, begin] of [["Lasso", () => act("lasso-select", 200)], ["Annotate", () => act("comment-mode", 400)], ["Via", () => act("via")]])
    await check("press: " + what + " keeps a press that lands on a " + name, async () => {
      const points = await start(), before = await inPage(() => JSON.stringify([WaffleNavHost.doc().rooms, WaffleNavHost.doc().items.find(i => i.id === "j1")])); await begin(); await press(...points); await page.mouse.up(); await wait(120);
      assert.equal(await inPage(() => JSON.stringify([WaffleNavHost.doc().rooms, WaffleNavHost.doc().items.find(i => i.id === "j1")])), before); await key("Escape"); await key("Escape"); await act("select");
    });
  await check("press: an element over a part group's label gets the press", async () => {
    const points = await groupDrag(), [x, y] = await at(points[0]);
    await inPage(([x, y]) => { const d = document.createElement("div"); d.id = "cover"; d.style.cssText = `position:fixed;z-index:99999;left:${x - 20}px;top:${y - 20}px;width:40px;height:40px`; document.body.append(d); }, [x, y]);
    try { assert.deepEqual(await tries(points), [false, false]); } finally { await inPage(() => document.getElementById("cover").remove()); }
  });
  await check("press: a tab in the other pane only makes that pane the active one", async () => {
    await roomDrag(); await inPage(() => WaffleNavHost.openSplit("right", WaffleNavHost.doc().id)); await wait(400); const before = await design();
    const [x, y] = await inPage(() => { const q = WaffleNavHost.panes().find(p => !p.active), b = q.canvas.getBoundingClientRect(), s = q.view.worldToScreen([15, 10]); return [b.left + s[0] + 12, b.top + s[1] - 8]; });
    await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + 30, y + 30, {steps:3}); await page.mouse.up(); await wait(120);
    assert.equal(await design(), before); await act("split-close", 200);
  });
  for (const [name, start] of [["room tab", roomDrag], ["part group", groupDrag]]) for (const first of ["", "Escape"])
    await check("press: History opened over a drag of a " + name + (first && " that Escape ended") + " puts it back, and the next click works", async () => {
      const points = await start(), before = await design(), depth = await steps(); await press(...points); if (first) await key(first);
      await key("ControlOrMeta+Alt+z", 800); assert.ok(await inPage(() => WaffleNavHost.panes()[0].covered), "control: History covers the board");
      await page.mouse.up(); await wait(80); assert.equal(await live(), false); await inPage(() => WaffleDocViews.close("history")); await wait(400);
      await click([40, 15]); assert.equal(await selected(), "j2"); assert.equal(await design(), before); assert.equal(await steps(), depth);
    });
  await check("press: the pointer is free again as soon as Escape ends a drag", async () => {
    const [from, to] = await roomDrag(); await press(from, to); await key("Escape"); await act("via"); await move([5, 35]);
    const p = await inPage(() => WaffleNavHost.pointer()); await page.mouse.up(); await act("select"); assert.ok(Math.hypot(p[0] - 5, p[1] - 35) < 1, p.join());
  });
  for (const locked of [false, true]) await check("press: in Board Planning a " + (locked ? "locked " : "") + "room's tab does not select the region under it", async () => {
    const points = await roomDrag(); await inPage(() => WaffleLazy.need(["WaffleRigidFlex", "WaffleStackup"]));
    await inPage(locked => { const h = WaffleNavHost, d = h.doc(); if (locked) h.edit(() => { d.rooms[0].locked = true; }, undefined, [{doc:d, items:[], fields:true}]); h.act("view-planning"); h.select(["j2"], "j2"); }, locked); await wait(200);
    await press(...points); await page.mouse.up(); await wait(150); assert.equal(await selected(), "j2"); assert.match(await status(), locked ? /is locked/ : /Moved room/);
    await click([8, 35]); assert.equal(await selected(), "", "control: a click in the region takes it");
    // Cmd or Ctrl takes it out of the selection and puts it back.
    const regions = () => inPage(() => document.querySelector("#inspector .pcbdraw-tool h3")?.textContent || ""), one = await regions(); assert.ok(one);
    for (const want of ["", one]) { await page.keyboard.down("ControlOrMeta"); await click([8, 35]); await page.keyboard.up("ControlOrMeta"); await wait(100); assert.equal(await regions(), want); }
    await act("view-2d");
  });
  await check("press: a board of a panel that takes no edit is picked, also by a hand that slips", async () => {
    await panelDrag(); const p = await inPage(() => { const h = WaffleNavHost, c = WafflePanel.layout(h.project(), h.doc()).instances[0].box; return [(c[0] + c[2]) / 2, (c[1] + c[3]) / 2]; });
    await inPage(() => { globalThis.__collab = globalThis.WaffleKernelHost.provide("collab", {guardDocument: () => "Someone else edits this.", isDocumentBlocked: () => true, lockingActive: () => true}); });
    try { const [x, y] = await at(p); await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + 6, y); await page.mouse.up(); await wait(150); assert.match(await inPage(() => document.querySelector("#inspector").textContent), /row 1, column 1/i); }
    finally { await inPage(() => { globalThis.WaffleKernelHost.provide("collab", __collab); }); }
  });
  await check("press: Move Room carries the room with the pointer, and rings what it snaps to in the same step", async () => {
    await roomDrag(); await act("room-move"); await click([20, 20]);
    const seen = () => inPage(() => [...document.querySelectorAll("canvas")].reduce((n, c) => { const g = c !== WaffleNavHost.canvas() && c.width && getComputedStyle(c).pointerEvents === "none" && c.getContext("2d"); return n + (g ? g.getImageData(0, 0, c.width, c.height).data.reduce((k, v, i) => k + (i % 4 === 3 && v > 0), 0) : 0); }, 0));
    const lit = []; for (const p of [[33, 33], [49.8, 30.2], [35, 34]]) { await page.mouse.move(...await at(p)); await wait(120); lit.push(await seen() > 0); }
    await key("Escape"); assert.deepEqual(lit, [false, true, false]);
  });
  await check("press: a locked room takes the press and stays", async () => {
    const points = await roomDrag(); await inPage(() => { const h = WaffleNavHost, d = h.doc(); h.edit(() => { d.rooms[0].locked = true; }, undefined, [{doc:d, items:[], fields:true}]); h.select(["j2"], "j2"); });
    assert.deepEqual(await tries(points), [false, false]); assert.match(await status(), /is locked/); assert.equal(await selected(), "j2", "no selection box started");
  });
  // A handle against what else could claim the press: markers, pins, modes, tabs, other pointers.
  const review = p => inPage(async p => { await WaffleLazy.need("WaffleReviewCommentsUI"); const h = WaffleNavHost; h.edit(() => WaffleReviewComments.add(h.project(), {doc:h.currentId(), anchor:{kind:"point", at:p}, text:"Check this", author:"T"})); h.redraw(); }, p);
  // Where a pin's head is drawn, and whether a press there is the pin's.
  const pinned = async p => { await review(p); await wait(400); const spot = await inPage(() => { const h = WaffleNavHost, c = h.canvas(), b = c.getBoundingClientRect(), pane = h.panes().find(p => p.active), id = h.project().review && Object.values(h.project().review.records).at(-1).id, hits = [];
    for (let y = 0; y < b.height; y += 2) for (let x = 0; x < b.width; x += 2) if (WaffleReviewCommentsUI.pinAt(pane, b.left + x, b.top + y)?.id === id) hits.push([x, y]);
    return hits.length && h.view().screenToWorld(hits[hits.length >> 1]); }); assert.ok(spot, "control: the pin shows"); return spot; };
  const pinOpen = () => page.locator(".rvc-panel, [data-dock-panel=comments]").filter({visible:true}).count();
  // The region's corner is put where the marker lies.
  const cornerTo = p => inPage(p => { const h = WaffleNavHost, i = h.doc().items.find(i => i.id === "g"); h.edit(() => { i.points[2] = p; }, undefined, [i]); }, p);
  const INK = {...REGION, layer:"Top Overlay"}, away = p => [p[0] + 4, p[1] + 3];
  const COVERS = {
    "a comment pin":{over:false, cover:async () => { const p = await pinned([30, 25]); await cornerTo(p); return p; }},
    "a DRC marker":{over:true, cover:async () => {
      await act("drc", 500); const p = await inPage(() => { const h = WaffleNavHost, v = h.view(), c = h.canvas(), b = c.getBoundingClientRect(), pane = h.panes().find(p => p.active), hits = [];
        for (let y = 0; y < b.height; y += 2) for (let x = 0; x < b.width; x += 2) if (WaffleDRCView.markerAt(pane, b.left + x, b.top + y)) hits.push([x, y]);
        return hits.length && v.screenToWorld(hits[hits.length >> 1]); });
      assert.ok(p, "control: the marker shows"); await cornerTo(p); await wait(500); return p;
    }}
  };
  for (const [name, {cover, over}] of Object.entries(COVERS)) for (const on of [true, false]) await check("press: " + (on ? "a handle under " + name + " gets the press" : "where the outline is not selected " + name + (over ? " leaves it to the via there" : " gets it")), async () => {
    await setup([INK, {...VIA, x:30, y:25}, {...VIA, id:"w", x:30.4, y:25, net:"VCC"}]); const p = await cover();
    await inPage(on => WaffleNavHost.select(on ? ["g"] : [], on ? "g" : undefined), on); await wait(120);
    const was = await point("g"); await press(p, away(p)); const begun = await live(); await page.mouse.up(); await wait(200);
    assert.deepEqual([begun, await point("g") !== was], [on || over, on], await status()); if (!on && over) assert.notEqual(await selected(), "g"); await key("Escape");
  });
  await check("press: a comment pin over a room's tab keeps the press", async () => {
    const [from] = await roomDrag(), p = await pinned(from), before = await design(); await press(p, away(p)); assert.equal(await live(), false); await page.mouse.up(); await wait(120); assert.equal(await design(), before);
  });
  await check("press: in Board Planning a comment pin yields to a bend line, and keeps a press over a region", async () => {
    await lineDrag(); const p = await pinned([10, 30]); await click(p); await wait(400); await planning(); assert.equal(await shown(), "", "(the pin opened Comments over Properties)");
    const cdp = await page.context().newCDPSession(page), [x, y] = await at([10, 20]); await cdp.send("Input.dispatchTouchEvent", {type:"touchStart", touchPoints:[{x, y}]}); await cdp.send("Input.dispatchTouchEvent", {type:"touchEnd", touchPoints:[]}); await cdp.detach();
    await wait(400); assert.equal(await shown(), "Board region", "control: a finger's tap beside the pin takes the region");
    const over = await pinned([30, 20]); await click([30, over[1]]); assert.equal(await shown(), "Bend line");
  });
  await check("press: with Shift or Ctrl a comment pin in a selected stiffener, or over a panel's handle, keeps the press", async () => {
    const opens = async (p, k) => { await inPage(() => { if (WaffleReviewCommentsUI.isOpen()) WaffleReviewCommentsUI.toggle(); WaffleWorkbench.revealPanel("properties"); }); assert.equal(await pinOpen(), 0, "control"); await page.keyboard.down(k); await click(p); await page.keyboard.up(k); await wait(400); assert.ok(await pinOpen(), k + " at " + p + "; " + await status()); };
    await flexBoard(); const p = await pinned([50, 20]); await planning(); await click([50, 28]); assert.equal(await shown(), "Stiffener", "control");
    for (const k of ["Shift", "Control", "Meta"]) { await opens(p, k); await inPage(() => WaffleWorkbench.revealPanel("properties")); assert.equal(await shown(), "Stiffener", k + " leaves it selected"); }
    await act("view-2d"); const [[x, y]] = await panelDrag(); await pinned([x, y + await inPage(() => 22 / WaffleNavHost.view().scale())]); await opens([x, y], "Control");   // (a pin's head is drawn above its point)
  });
  await check("press: with a shape tool, a click on a comment pin draws", async () => {
    await setup([VIA]); const p = await pinned([30, 20]); await act("pcb-line", 150); await click(p); await click(away(p)); await key("Escape", 150); assert.equal(await size(), 2);
  });
  for (const [name, start, entry] of [["room's tab", roomDrag, "room move"], ["part group's label", groupDrag, "group move"]]) for (const last of ["shape", entry]) await check("press: an outline's handle over a " + name + " gets the press, with the " + last + " tool loaded last", async () => {
    const [from] = await start(), others = () => inPage(() => { const d = WaffleNavHost.doc(); return JSON.stringify([d.rooms, d.items.filter(i => i.id !== "g")]); });
    await inPage(([g, p, last]) => { const h = WaffleNavHost; h.addLiveTool(__added(last)); h.edit(() => h.doc().items.push({...g, points:[p, [p[0] + 20, p[1]], [p[0] + 20, p[1] + 12], [p[0], p[1] + 12]]})); }, [INK, from, last]); await wait(120);
    try {
      for (const on of [false, true]) {
        await inPage(on => WaffleNavHost.select(on ? ["g"] : [], on ? "g" : undefined), on); await wait(80);
        const was = await point("g"), rest = await others(); await press(from, away(from)); await page.mouse.up(); await wait(120);
        assert.deepEqual([await point("g") !== was, await others() !== rest], [on, !on], (on ? "" : "control: not selected; ") + await status()); if (!on) await undo();
      }
    } finally { await inPage(() => WaffleNavHost.addLiveTool(__added("shape"))); }
  });
  for (const [what, begin] of [["Lasso", "lasso-select"], ["Annotate", "comment-mode"]]) await check("press: " + what + " keeps a press that lands on an outline's handle", async () => {
    const points = await DRAGS["shape's corner"](), was = await point("g"); await act(begin, 400); await inPage(() => WaffleNavHost.select(["g"], "g")); await wait(80);
    await press(...points); await page.mouse.up(); await wait(120); assert.equal(await point("g"), was); await key("Escape"); await key("Escape"); await act("select");
  });
  for (const name of ["shape's corner", "bend line", "board corner", "room's corner"]) await check("press: another pointer's release leaves a drag of a " + name + " in the hand", async () => {
    const points = await DRAGS[name](), before = await design(); await press(...points);
    await inPage(() => { WaffleNavHost.canvas().dispatchEvent(new PointerEvent("pointerup", {bubbles:true, pointerId:77, pointerType:"mouse", button:0})); });
    assert.ok(await live()); assert.equal(await design(), before); await page.mouse.up(); await wait(120); assert.notEqual(await design(), before, "its own release drops it");
  });
  await check("press: an arrow key during a drag leaves no keyboard cursor behind", async () => {
    const byKey = () => inPage(() => WaffleNavHost.keyState({target:WaffleNavHost.canvas()}).cursorAt), [from, to] = await DRAGS["shape's corner"](); await press(from, to);
    await key("ArrowLeft"); assert.equal(await byKey(), true, "control"); await move([36, 31]); assert.equal(await byKey(), false); await page.mouse.up(); await wait(120); assert.equal(await byKey(), false);
  });
  await check("press: a press on a region that was cancelled is not taken by the next release", async () => {
    for (const end of ["pointercancel", "lostpointercapture"]) {
      await lineDrag(); await click([30, 15]); const [x, y] = await at([10, 20]);
      await inPage(([x, y]) => { WaffleNavHost.canvas().dispatchEvent(new PointerEvent("pointerdown", {bubbles:true, cancelable:true, pointerId:1, pointerType:"mouse", button:0, buttons:1, clientX:x, clientY:y, shiftKey:true})); }, [x, y]);
      await lose(end); await click([30, 15]); await wait(100); assert.match(await status(), /^Bend 1 selected/, end);
    }
  });
  await check("press: Shift on the handle of a selected bend line takes it out of the selection", async () => {
    const points = await lineDrag(), before = await design(); await click(points[0]); assert.equal(await shown(), "Bend line", "control");
    await page.keyboard.down("Shift"); await press(...points); await page.mouse.up(); await page.keyboard.up("Shift"); await wait(100); assert.equal(await shown(), ""); assert.equal(await design(), before);
  });
  await check("press: Escape during a press on a region leaves it unselected", async () => {
    await lineDrag(); await move([10, 20]); await page.mouse.down(); await key("Escape"); await page.mouse.up(); await wait(100); assert.equal(await shown(), "");
    await click([10, 20]); await wait(100); assert.equal(await shown(), "Board region", "control");
  });
  await check("press: Alt on an edge's midpoint makes an arc, and beside a handle it pans", async () => {
    await DRAGS["shape's corner"](); const count = () => inPage(() => WaffleNavHost.doc().items.find(i => i.id === "g").points.length), camera = () => inPage(() => JSON.stringify(WaffleNavHost.view().camera())), view = await camera();
    await page.keyboard.down("Alt"); await press([30, 17.5], [34, 17.5]); await page.mouse.up(); await page.keyboard.up("Alt"); await wait(120);
    assert.ok(await count() > 5, "the edge is an arc of " + await count() + " points"); assert.equal(await camera(), view);
    await setup([POUR, VIA], ["p"]); for (const [p, net] of [[[20, 25], false], [[50, 30], true]]) { await page.keyboard.down("Alt"); await click(p); await page.keyboard.up("Alt"); await wait(120); assert.equal(/GND highlighted/.test(await status()), net, "Alt+click at " + p); }
    await key("Escape"); await DRAGS["shape's corner"]();
    await page.keyboard.down("Alt"); await press([45, 10], [50, 14]); await page.mouse.up(); await page.keyboard.up("Alt"); await wait(120); assert.notEqual(await camera(), view);
  });
  await check("press: Alt+click still highlights a net while a shape is carried by its corner", async () => {
    // (The design worker answers nothing during a carry, so the board's own net has to do.)
    await setup([POUR, VIA], ["p"]); await move([20, 15]); await act("move-selection", 200); await click([20, 15]); await move([49, 29]); await move([50, 30]); assert.ok(await live(), "carried");
    await page.keyboard.down("Alt"); await click([50, 30]); await page.keyboard.up("Alt"); await wait(500);
    assert.equal(await inPage(() => WaffleNavHost.highlight()), "GND", await status()); assert.ok(await live(), "still carried"); await key("Escape", 100);
  });
  await check("press: a net asked for while objects are carried is the project's net, or none", async () => {
    // Two sheets with a net OUT each: the child's is OUT_CH1 in the project and on the board.
    const open = kind => inPage(async a => {
      const h = WaffleNavHost, p = Waffle.project("Nets", [a.DEF]), root = p.documents.find(d => d.kind === "schematic"), board = p.documents.find(d => d.kind === "pcb"), child = Waffle.projectSheet(p, "Channel", root);
      const net = id => [{id:id + "w", kind:"wire", points:[[5, 32], [25, 32]]}, {id:id + "l", kind:"netlabel", x:5, y:32, text:"OUT"}];
      root.items = [...net("r"), {id:"s1", kind:"sheetsymbol", name:"CH1", sheet:child.id, x:40, y:0, w:20, h:15, entries:[]}]; child.items = [...net("c"), {...a.PART, pinNets:undefined}];
      board.outline = [[0, 0], [60, 0], [60, 40], [0, 40]]; board.items = [a.PART, {id:"bw", kind:"track", points:[[5, 32], [25, 32]], width:.5, layer:"Top", net:"OUT_CH1"}];
      p.documents.push(child); p.rules = {version:1, list:[{id:"scope", type:"ercNetScope", name:"Scope", enabled:true, priority:1, scope:WaffleDesignQueryRecord.selector("all"), where:"schematic", netScope:"hierarchical"}]};
      await h.replaceProject(p, {force:true, copy:true}); await h.selectDocument(a.kind === "pcb" ? board.id : child.id); h.act("select"); h.view().restoreCamera({...h.view().camera(), cx:20, cy:20, scale:14}); h.redraw();
      await WaffleLazy.need("WaffleCrossProbe"); h.select(["j1"], "j1"); h.canvas().focus();
    }, {DEF, PART:part("j1", "J1", 20, 10), kind});
    const alt = async () => { await page.keyboard.down("Alt"); await click([15, 32]); await page.keyboard.up("Alt"); };
    const probe = () => inPage(() => { const h = WaffleNavHost, d = h.doc(); WaffleCrossProbe.probe(WaffleCounterparts.targetAt(d, h.defs(), d.items.find(i => /^[cb]w$/.test(i.id)), [15, 32])); });
    // scoped: each sheet lights the net's objects on it that the project names, and none by its own names.
    const answer = () => inPage(() => ({net:WaffleNavHost.highlight(), scoped:WaffleNavHost.project().documents.every(d => d.kind !== "schematic" || !!WaffleNavHost.highlightMembers(d))}));
    for (const kind of ["schematic", "pcb"]) for (const ask of [alt, probe]) {
      const what = kind + " " + (ask === alt ? "Alt+click" : "cross-probe");
      await open(kind); await wait(150); await ask(); await wait(500);
      assert.deepEqual(await answer(), {net:"OUT_CH1", scoped:true}, "control: " + what + "; " + await status());
      await open(kind); await wait(50); await move([32, 20]); await act("move-selection", 200); await click([32, 20]); await move([33, 21]); await move([34, 21]); assert.ok(await live(), "carried");
      await ask(); await wait(500); const got = await answer();
      if (got.net || kind === "pcb" && ask === alt) assert.deepEqual(got, {net:"OUT_CH1", scoped:true}, what); else assert.match(await status(), /^The nets of several sheets cannot be read/, what);
      await key("Escape", 100);
    }
  });
  await check("press: the ring shows at what an outline's corner snaps to", async () => {
    await DRAGS["shape's corner"](); const seen = () => inPage(() => [...document.querySelectorAll("canvas")].reduce((n, c) => { const g = c !== WaffleNavHost.canvas() && c.width && getComputedStyle(c).pointerEvents === "none" && c.getContext("2d"); return n + (g ? g.getImageData(0, 0, c.width, c.height).data.reduce((k, v, i) => k + (i % 4 === 3 && v > 0), 0) : 0); }, 0));
    await press([30, 25], [40, 20]); const off = await seen(); await move([49.8, 30.2]); await wait(120); const on = await seen(); await page.mouse.up(); await wait(120);
    assert.ok(on > off, off + " / " + on); assert.deepEqual(JSON.parse(await point("g"))[2], [50, 30]);
  });
  await check("press: a finger drags an outline's handle, and a second finger puts it back", async () => {
    const cdp = await page.context().newCDPSession(page), touch = (type, ...p) => cdp.send("Input.dispatchTouchEvent", {type, touchPoints:p.map(([x, y], id) => ({id, x, y}))});
    for (const second of [false, true]) {
      const [from, to] = await DRAGS["shape's corner"](), was = await point("g"), a = await at(from), b = await at(to);
      await touch("touchStart", a); for (const k of [.3, .6, 1]) { await touch("touchMove", [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k]); await wait(40); }
      assert.ok(await live(), "control: the finger holds it; " + await status());
      if (second) { await touch("touchStart", b, [b[0] + 120, b[1]]); await wait(60); assert.equal(await live(), false); }
      await touch("touchEnd"); await wait(150); assert.equal(await point("g") !== was, !second);
    }
    await cdp.detach();
  });
  await check("press: a finger drags a bend line that is selected, and pans over one that is not", async () => {
    const cdp = await page.context().newCDPSession(page), touch = (type, ...p) => cdp.send("Input.dispatchTouchEvent", {type, touchPoints:p.map(([x, y], id) => ({id, x, y}))}), camera = () => inPage(() => JSON.stringify(WaffleNavHost.view().camera()));
    for (const on of [false, true]) {
      const [from, to] = await lineDrag(); if (on) await click(from); const before = await design(), view = await camera(), a = await at(from), b = await at(to);
      await touch("touchStart", a); for (const k of [.2, .5, 1]) { await touch("touchMove", [a[0] + (b[0] - a[0]) * k, a[1]]); await wait(40); } await touch("touchEnd"); await wait(700);
      assert.deepEqual([await design() !== before, await camera() !== view], [on, !on], await status());
    }
    await cdp.detach();
  });
  await check("press: right click closes a shape and opens no menu, also where Select is in hand after it", async () => {
    const menus = () => page.locator(".nav-menu").count();
    await setup([VIA]); await act("pcb-region", 150); for (const p of L3) await click(p); await click([20, 25], {button:"right"}); await wait(150); assert.equal(await size(), 2); assert.equal(await menus(), 0);
    await flexBoard(); await act("split-region", 200); for (const p of [[10, -2], [10, 42]]) await click(p); await click([12, 20], {button:"right"}); await wait(300); assert.equal(await menus(), 0, "after a split; " + await status());
    assert.equal(await inPage(() => WaffleNavHost.doc().stackup.regions.length), 4, "the board is split");
  });
  const twice = async p => { await page.mouse.dblclick(...await at(p)); await wait(250); };
  await check("press: a double click closes a shape, with the corners of its two presses", async () => {
    await setup([VIA]); await act("pcb-region", 150); await click([5, 20]); await click([15, 20]); await twice([15, 30]); assert.equal(await size(), 2, await status());
    assert.equal(await inPage(() => WaffleNavHost.doc().items.find(i => i.kind === "graphic").points.length), 3); assert.equal(await live(), false);
  });
  await check("press: a double click on a bend line opens Properties, and on a pour its own", async () => {
    await lineDrag(); await inPage(() => { globalThis.__twice = 0; document.addEventListener("dblclick", () => __twice++); });
    await twice([30, 15]); assert.equal(await shown(), "Bend line"); assert.equal(await tool(), "select"); assert.equal(await inPage(() => __twice), 0, "what listens after the canvas hears no taken one");
    await twice([64, 20]); assert.equal(await inPage(() => __twice), 1, "control");
    await act("view-2d"); await setup([POUR, VIA]); await twice([10, 15]); await wait(300); assert.ok(await page.locator("dialog[open]").count(), "the pour's dialog"); await key("Escape", 200);
  });
  await check("press: a double click on a panel's tab makes that edge's tabs automatic", async () => {
    await panelDrag(); const tab = await inPage(async () => { const h = WaffleNavHost, G = WafflePanel.layout(h.project(), h.doc()), t = G.tabs[0]; h.edit(() => { h.doc().panel = WafflePanel.normalize({...h.doc().panel, tabs:{...h.doc().panel.tabs, manual:{[t.key]:[.5]}}}); }); h.redraw();
      return WafflePanel.layout(h.project(), h.doc()).tabs.find(q => q.key === t.key).rect; }).then(r => [(r[0] + r[2]) / 2, (r[1] + r[3]) / 2]); await wait(150);
    const manual = () => inPage(() => Object.keys(WaffleNavHost.doc().panel.tabs.manual || {}).length); assert.equal(await manual(), 1, "control"); await twice(tab); assert.equal(await manual(), 0, await status());
  });
  await check("press: a double click on a drawing's text opens it, and ends a line", async () => {
    const P = await drawing(), n = await lines(); await click(P[0]); await twice(P[1]); assert.equal(await lines(), n + 1, "the line ends"); await act("select");
    const p = await inPage(() => { const h = WaffleNavHost, d = h.doc(); let id; h.edit(() => { id = WaffleDrawing.apply(h.project(), d, [{op:"add_text", sheet:d.drawing.sheets[0].id, x:60, y:60, text:"Note"}])[0].id; });
      const v = h.view(), c = h.canvas(); h.redraw(); for (let y = 10; y < c.clientHeight; y += 4) for (let x = 10; x < c.clientWidth; x += 4) { const w = v.screenToWorld([x, y]); if (h.toolAt(w, v.scale())?.item?.id === id) return w; } });
    assert.ok(p, "control: the text shows"); await twice(p); assert.ok(await page.locator("dialog[open]").count()); await key("Escape", 200);
  });
  await check("a part group's drop moves a part that is off the grid by the same step", async () => {
    const [from, to] = await groupDrag(), x = 10.00004;
    await inPage(x => { const h = WaffleNavHost, d = h.doc(), i = d.items.find(i => i.id === "j1"); h.edit(() => { i.x = x; }, undefined, [{doc:d, items:[i]}]); }, x);
    await press(from, to); await page.mouse.up(); await wait(120);
    const step = await inPage(x => WaffleNavHost.doc().items.find(i => i.id === "j1").x - x, x);
    assert.ok(step > .4 && Math.abs(step * 2 - Math.round(step * 2)) < 1e-6, "moved by " + step);
  });
  for (const [name, start] of Object.entries(DRAGS)) await check("escape: an edit that lands by itself leaves a drag of a " + name + " in the hand", async () => {
    const [from, to] = await start(); await press(from, to);
    await inPage(() => { const h = WaffleNavHost, b = h.project().documents.find(d => d.kind === "pcb"), v = b.items.find(i => i.id === "v"); h.edit(() => { v.x += 1; }, undefined, [{doc:b, items:[v]}]); });
    assert.ok(await live(), "still held"); const mid = await design(); await page.mouse.up(); await wait(120); assert.notEqual(await design(), mid, "the drop lands");
  });
  await check("escape: a drop that throws leaves no room in the hand", async () => {
    const [from, to] = await roomDrag(); await press(from, to);
    await inPage(() => { const h = WaffleNavHost, edit = h.edit; h.edit = () => { h.edit = edit; throw Error("drop failed"); }; });
    await page.mouse.up(); await wait(60); assert.match(errors.splice(0).join(), /drop failed/); assert.equal(await live(), false);
    const before = await design(); await move(from); assert.equal(await design(), before);
    await press(from, to); await page.mouse.up(); await wait(100); assert.notEqual(await design(), before, "the next drag works");
  });
  await check("escape: a finger's room drag takes one Escape, and the selection stays", async () => {
    const cdp = await page.context().newCDPSession(page), [from, to] = await roomDrag();
    const touch = (type, p) => cdp.send("Input.dispatchTouchEvent", {type, touchPoints:p ? [{id:1, x:p[0], y:p[1]}] : []});
    for (const end of ["Escape", "touchCancel"]) {
      await inPage(() => WaffleNavHost.select(["j2"], "j2")); await wait(80);
      const a = await at(from), b = await at(to), before = await design();
      await touch("touchStart", a); await wait(650); for (const k of [.3, .6, 1]) { await touch("touchMove", [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k]); await wait(40); }
      assert.ok(await live(), end + ": control: the finger holds the room; " + await status());
      if (end === "Escape") { await key("Escape"); assert.equal(await live(), false); assert.equal(await selected(), "j2", "the same Escape keeps the selection"); await touch("touchEnd"); }
      else { await touch("touchCancel"); await wait(60); assert.equal(await live(), false, "a cancelled touch lets the room go"); }
      await move([5, 35]); await wait(60); assert.equal(await design(), before, end + ": the room is where it was");
    }
    await cdp.detach();
  });
  await check("escape: every press reaches the extension stop key", async () => {
    await inPage(() => { globalThis.__escapes = 0; globalThis.__count = e => { if (e.key === "Escape") __escapes++; }; addEventListener("keydown", __count, true); });
    const [from, to] = await roomDrag(); await press(from, to); for (let k = 0; k < 3; k++) await key("Escape"); await page.mouse.up();
    await inPage(() => removeEventListener("keydown", __count, true)); assert.equal(await inPage(() => __escapes), 3);
  });
  await check("escape: a key of an input method cancels nothing", async () => {
    const [from, to] = await roomDrag(); await press(from, to);
    await inPage(() => { WaffleNavHost.canvas().dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", bubbles:true, cancelable:true, isComposing:true})); });
    assert.ok(await live()); await key("Escape"); await page.mouse.up(); assert.equal(await live(), false);
  });

  await check("escape: a key of an input method closes no popover and clears no search", async () => {
    const after = composing => inPage(composing => {
      const K = WaffleUIKit, box = K.search({value:"abc", label:"Find"}), pop = K.popover({title:"Find", body:[box]}), press = to => to.dispatchEvent(new KeyboardEvent("keydown", {key:"Escape", bubbles:true, cancelable:true, isComposing:composing}));
      const root = pop.root || pop; let closed = false; root.addEventListener("close", () => { closed = true; });
      document.body.append(root); press(box.input); const text = box.input.value; box.input.value = ""; press(box.input);
      const open = root.isConnected && !closed; root.remove(); return [text, open];
    }, composing);
    assert.deepEqual(await after(true), ["abc", true]); assert.deepEqual(await after(false), ["", false], "control: the same key, not composing");
  });

  // Modes over Select: one at a time, whichever module loaded first (every command: tests/editor/browser-live-commands.cjs).
  const lassoOn = () => inPage(() => WaffleLasso.active()), annotateOn = () => inPage(() => WaffleReviewAnnotate.isOn());
  for (const [first, second] of [["lasso-select", "comment-mode"], ["comment-mode", "lasso-select"]]) await check("escape: " + second + " ends " + first + ", and one press ends it", async () => {
    await setup([VIA]); await act(first, 150); assert.deepEqual([await lassoOn(), await annotateOn()], [first === "lasso-select", first !== "lasso-select"], "control: the first is on");
    await act(second, 150); assert.deepEqual([await lassoOn(), await annotateOn()], [second === "lasso-select", second !== "lasso-select"], "only the second is on");
    await key("Escape", 120); assert.deepEqual([await lassoOn(), await annotateOn()], [false, false]);
  });
  await check("escape: a cancelled pointer ends Annotate's area, and the next press is the palette's", async () => {
    await setup([VIA]); await act("comment-mode", 150); await press([10, 10], [20, 20]); await lose("pointercancel"); await page.mouse.up();
    await act("command-palette", 400); const box = page.locator("dialog[open] input, [role=dialog] input").first(); assert.ok(await box.isVisible(), "control: the palette is open");
    await key("Escape", 250); assert.equal(await box.isVisible(), false); assert.equal(await annotateOn(), true); await key("Escape"); assert.equal(await annotateOn(), false);
  });
  await check("escape: the palette closes before the lasso, and its box keeps Backspace", async () => {
    await setup([{...VIA, x:18, y:12}]); await act("lasso-select", 150); await click([10, 10]); await click([20, 10]); await click([20, 20]);
    await act("command-palette", 400); const box = page.locator("dialog[open] input, [role=dialog] input").first(); await box.fill("via"); await box.press("Backspace"); await wait(60);
    assert.equal(await box.inputValue(), "vi");
    await key("Escape", 250); assert.equal(await box.isVisible(), false, "the palette closes"); assert.equal(await lassoOn(), true);
    await inPage(() => WaffleNavHost.canvas().focus()); await key("Enter", 100); assert.equal(await selected(), "v", "the lasso kept its three corners");
  });
  const SKEWED = [track("d0", "D0", [[5, 25], [45, 25]]), track("d1", "D1", [[5, 30], [40, 30]])];
  const tuning = () => page.locator(".bus-route-hint").count();
  // A field of Properties used before a mode began, or while it is on: the keys are the mode's from its start and from a press on the board.
  const FIELDS = {"a text field":"input:not([type=checkbox])", "a dropdown":"select"};
  const swapOn = async () => !/Swap ended/.test(await status());
  for (const [what, css] of Object.entries(FIELDS)) {
    const use = async () => {
      const field = page.locator("[data-dock-panel=properties] " + css).filter({visible:true}).first();
      await field.focus(); assert.ok(await field.evaluate(n => n === document.activeElement), "control: the field has the focus");
    };
    await check("escape: with " + what + " used, the lasso takes Backspace and Enter", async () => {
      await setup([part("j1", "J1", 40, 10), {...VIA, x:18, y:12}, {...VIA, id:"w", x:12, y:18}], ["j1"]); await wait(200); await act("lasso-select", 150); await use(); const before = await design();
      for (const p of [[10, 10], [20, 10], [20, 20], [10, 20]]) await click(p);
      await key("Backspace"); await key("Enter", 100); assert.equal(await selected(), "v", "without the last corner"); assert.equal(await design(), before, "and the field changed nothing");
    });
    for (const [action, on, press] of [["lasso-select", lassoOn, [10, 10]], ["pin-swap", swapOn, [20, 15]], ["gate-swap", swapOn, [20, 15]], ["bus-tune-group", async () => !!await tuning()]]) {
      const start = async before => { await (press ? setup(PAIR, ["j1"]) : setup(SKEWED, ["d0", "d1"])); await wait(200); if (before) await use(); await act(action, press ? 150 : 400); assert.ok(await on(), "control: it is on"); };
      await check("escape: " + what + " used before " + action + " costs no press", async () => { await start(true); await key("Escape"); assert.equal(await on(), false); });
      if (press) await check("escape: " + what + " used during " + action + " costs no press after one on the board", async () => {
        await start(); await use(); await click(press); await key("Escape"); assert.equal(await on(), false);
      });
    }
  }
  // A mode is asked first and alone, whatever else lies there; what ends a drag of its own leaves the mode on.
  await inPage(() => WaffleLazy.need(["WaffleCrossProbe", "WaffleContextMenu"].filter(n => WaffleLazy.modules().includes(n))));
  const menus = () => page.locator(".nav-menu").count(), menu = () => page.locator(".nav-menu").first().waitFor({timeout:4000});
  const RING = [[25, 20], [35, 20], [35, 30], [25, 30]], ringed = async (from = 0) => { for (const p of RING.slice(from)) await click(p); await key("Enter", 120); };
  const CLASH = [{...VIA, x:30, y:25}, {...VIA, id:"w", x:30.4, y:25, net:"VCC"}];
  for (const how of ["Escape", "Undo", "a cancelled pointer", "a lost pointer"]) await check("press: " + how + " during a drag of the lasso drops that drag only", async () => {
    await setup([{...VIA, x:30, y:25}, {...VIA, id:"w", x:50, y:10}]); const depth = await steps(), before = await design(); await act("lasso-select", 150); await press([45, 5], [55, 15]);
    await CANCELS[how](); assert.equal(await lassoOn(), true, "the lasso stays"); await move([45, 15]); await page.mouse.up(); await wait(80); assert.equal(await lassoOn(), true); assert.equal(await selected(), "");
    await ringed(); assert.equal(await selected(), "v", "the next outline has nothing of it"); assert.equal(await lassoOn(), false); assert.equal(await design(), before); assert.equal(await steps(), depth);
  });
  await check("press: a second finger ends a drag of the lasso only, and a long press ends the lasso without a menu", async () => {
    const cdp = await page.context().newCDPSession(page), touch = (type, ...p) => cdp.send("Input.dispatchTouchEvent", {type, touchPoints:p.map(([x, y], id) => ({id, x, y}))});
    await setup([{...VIA, x:30, y:25}]); await act("lasso-select", 150); const a = await at([20, 15]), b = await at([40, 15]);
    await touch("touchStart", a); for (const k of [.3, .6, 1]) { await touch("touchMove", [a[0] + (b[0] - a[0]) * k, a[1]]); await wait(40); }
    await touch("touchStart", b, [b[0] + 120, b[1]]); await wait(60); await touch("touchEnd"); await wait(120); assert.equal(await lassoOn(), true); assert.equal(await selected(), "");
    await touch("touchStart", a); await wait(700); await touch("touchEnd"); await wait(200); assert.equal(await lassoOn(), false, await status()); assert.equal(await menus(), 0);
    await act("select"); await touch("touchStart", a); await wait(700); await touch("touchEnd"); await menu(); await key("Escape"); await cdp.detach(); // (control)
  });
  await check("press: a lasso can start on a clearance marker", async () => {
    await setup([INK, ...CLASH, {...VIA, id:"far", x:50, y:10}]); const p = await COVERS["a DRC marker"].cover(); await inPage(() => { WaffleNavHost.select([]); }); await act("lasso-select", 150);
    await click(p); assert.equal(await inPage(() => !!WaffleDRCView.focused()), false, "the violation is not opened"); await click([55, 5]); await click([55, 20]); await key("Enter", 120); assert.equal(await selected(), "far");
  });
  await check("press: Pin Swap takes a pad that has a violation", async () => {
    await setup([...PAIR.slice(0, 2), {...VIA, x:20.4, y:15, net:"VCC"}]); await act("drc", 500);
    const spot = await inPage(() => { const h = WaffleNavHost, b = h.canvas().getBoundingClientRect(), pane = h.panes().find(p => p.active), s = h.view().worldToScreen([20, 15]);
      for (let d = 0; d < 12; d++) for (const [x, y] of [[d, 0], [-d, 0], [0, d], [0, -d]]) if (WaffleDRCView.markerAt(pane, b.left + s[0] + x, b.top + s[1] + y)) return h.view().screenToWorld([s[0] + x, s[1] + y]); });
    assert.ok(spot, "control: the pad is marked"); await act("pin-swap", 200); const said = await status(); await click(spot); await wait(100);
    assert.notEqual(await status(), said); assert.match(await status(), /J1/); assert.equal(await inPage(() => !!WaffleDRCView.focused()), false); await key("Escape");
  });
  await check("press: a comment pin opens in Annotate, also over an outline's handle", async () => {
    await setup([INK, VIA]); const p = await pinned([30, 25]); await cornerTo(p); await inPage(() => { if (WaffleReviewCommentsUI.isOpen()) WaffleReviewCommentsUI.toggle(); }); await act("comment-mode", 400);
    await inPage(() => WaffleNavHost.select(["g"], "g")); await wait(80); assert.equal(await pinOpen(), 0, "control"); const was = await point("g");
    await press(p, away(p)); assert.equal(await live(), false); await page.mouse.up(); await wait(120); assert.equal(await point("g"), was);
    await click(p); await wait(400); assert.ok(await pinOpen(), await status()); assert.equal(await inPage(() => !!WaffleReviewAnnotate.state().locked), false, "and no new comment is begun"); await key("Escape"); await key("Escape"); await act("select");
  });
  for (const [what, begin, on] of [["the lasso", "lasso-select", lassoOn], ["Pin Swap", "pin-swap", () => swapOn()], ["Annotate", "comment-mode", annotateOn]]) await check("press: a right click ends " + what + " and opens no menu, and a right drag pans", async () => {
    await setup(PAIR); await act(begin, 400); const camera = () => inPage(() => JSON.stringify(WaffleNavHost.view().camera())), view = await camera(), [x, y] = await at([50, 10]);
    await page.mouse.move(x, y); await page.mouse.down({button:"right"}); await page.mouse.move(x + 60, y + 30, {steps:4}); await page.mouse.up({button:"right"}); await wait(100); assert.notEqual(await camera(), view); assert.equal(await on(), true, "still on");
    await click([50, 10], {button:"right"}); await wait(250); assert.equal(await on(), false); assert.equal(await menus(), 0);
    await click([50, 10], {button:"right"}); await menu(); await key("Escape"); // (control)
  });
  await check("press: a right click in Annotate goes back one step at a time", async () => {
    await setup(PAIR); await act("comment-mode", 400); await click([50, 30]); await wait(150); assert.ok(await inPage(() => WaffleReviewAnnotate.state().locked), "control");
    await click([10, 35], {button:"right"}); await wait(150); assert.deepEqual([await inPage(() => !!WaffleReviewAnnotate.state().locked), await annotateOn(), await menus()], [false, true, 0]);
    await click([10, 35], {button:"right"}); await wait(150); assert.deepEqual([await annotateOn(), await menus()], [false, 0]);
  });
  await check("press: a right click leaves a bus tuning that waits for Accept", async () => {
    await setup(SKEWED, ["d0", "d1"]); await act("bus-tune-group", 400); assert.equal(await tuning(), 1, "control: " + await status());
    await click([30, 10], {button:"right"}); await menu(); assert.equal(await tuning(), 1); await key("Escape"); await key("Escape"); await key("Escape");
  });
  const double = async p => { await page.mouse.dblclick(...await at(p)); await wait(400); return [await selected(), await status()]; };
  await check("press: a double click in Annotate or Pin Swap opens nothing else, and after a lasso it opens Properties", async () => {
    for (const mode of ["comment-mode", "pin-swap"]) {
      await setup(PAIR); await act(mode, 400); const [ids, said] = await double([50, 30]); assert.equal(ids, "", mode); assert.doesNotMatch(said, /^Properties/, mode); await key("Escape"); await key("Escape");
    }
    for (const lasso of [false, true]) { await setup(PAIR); if (lasso) { await act("lasso-select", 150); await key("Escape"); assert.equal(await lassoOn(), false); } const [ids, said] = await double([50, 30]); assert.equal(ids, "v"); assert.match(said, /^Properties: via/); }
  });
  await check("press: a lasso drag selects on a locked board, and with Control it takes out of the selection", async () => {
    const around = async () => { await move(RING[0]); await page.mouse.down(); for (const p of [...RING.slice(1), [25, 21]]) await move(p); await page.mouse.up(); await wait(120); };
    await setup([{...VIA, x:30, y:25}, VIA]); await inPage(() => { globalThis.collabWas = globalThis.WaffleKernelHost.provide("collab", {guardDocument: () => "Locked.", isDocumentBlocked: () => true, lockingActive: () => true}); });
    try { await act("lasso-select", 150); await around(); assert.equal(await selected(), "v"); assert.equal(await lassoOn(), false); } finally { await inPage(() => { globalThis.WaffleKernelHost.provide("collab", collabWas); }); }
    await setup([{...VIA, x:30, y:25}, {...VIA, id:"w", x:50, y:10}], ["v", "w"]); await act("lasso-select", 150);
    await page.keyboard.down("Control"); try { await around(); } finally { await page.keyboard.up("Control"); } assert.equal(await selected(), "w"); assert.equal(await menus(), 0);
  });
  const SHEET_MODES = {"the lasso":() => act("lasso-select", 200), Annotate:() => act("comment-mode", 400), "the channel picker":() => inPage(async () => { await WaffleLazy.need("WaffleSchChannels"); WaffleSchChannels.startPicker(); })};
  const sheetWith = async (items, two = []) => { await setup([], [], "schematic"); await inPage(async ([items, two]) => {
    await WaffleLazy.need(["WaffleSchObjects", "WaffleSheetWidgets", "WaffleConnectionPreview", "WaffleReviewAnnotate"].filter(n => WaffleLazy.modules().includes(n))); const h = WaffleNavHost, d = h.doc(), p = h.project();
    h.edit(() => { d.items.push(...items); if (two.length) p.documents.push({...Waffle.clone(d), id:"sheet2", name:"Sheet2", items:two}); }, "x"); h.select([]); }, [items, two]); await wait(400); };
  await check("press: a mode keeps a Ctrl+double click on a net label, a finger's tap on a problem marker and an entry of a sheet", async () => {
    const label = {id:"n1", kind:"netlabel", text:"SIG", x:20, y:10}, card = () => page.locator(".sheet-connection-card").count(), sheet = () => inPage(() => WaffleNavHost.currentId());
    // (A mode can end with either press, as the picker does. A Mac's Ctrl+click is no click: there ⌘ makes the double click.)
    const begins = {...SHEET_MODES, "the channel picker's second corner":async () => { await SHEET_MODES["the channel picker"](); await page.mouse.click(...await at([35, 20])); await wait(700); }};
    for (const [name, begin] of Object.entries(begins)) for (const held of ["Control", "Meta"]) {
      await sheetWith([label], [{...label, id:"n2"}]); await begin(); const was = await sheet();
      await page.keyboard.down(held); try { await page.mouse.dblclick(...await at([21, 9.5])); } finally { await page.keyboard.up(held); } await wait(300); assert.equal(await sheet(), was, name + " with " + held); assert.equal(await card(), 0, name + " with " + held); await key("Escape"); await key("Escape");
    }
    const cdp = await page.context().newCDPSession(page), shown = () => page.locator(".problem-hover").filter({visible:true}).count();
    for (const [name, begin] of [["Select", () => act("select")], ...Object.entries(SHEET_MODES)]) {
      await sheetWith([part("j1", "J1", 20, 15)]); await page.mouse.move(700, 890); await wait(400); await begin(); const [x, y] = await at([15.2, 15]);
      await cdp.send("Input.dispatchTouchEvent", {type:"touchStart", touchPoints:[{x, y}]}); await wait(60); await cdp.send("Input.dispatchTouchEvent", {type:"touchEnd", touchPoints:[]}); await wait(700); assert.equal(await shown(), name === "Select" ? 1 : 0, name); await key("Escape"); await key("Escape");
    }
    await cdp.detach();
    const entry = (id, offset) => ({id, name:id, io:"input", side:"left", offset}), picked = () => page.locator(".sheet-connection-properties select").first().inputValue();
    for (const [name, begin] of [...Object.entries(SHEET_MODES), ["Select", () => act("select")]]) {
      await sheetWith([]); await inPage(entries => { const h = WaffleNavHost, i = {...WaffleSchObjects.make("sheetsymbol", [10, 5], {name:"U_X", sheet:h.currentId(), entries}), id:"sym"}; h.edit(() => h.doc().items.push(i), "x", [i]); }, [entry("a", 5.08), entry("b", 10.16)]);
      await inPage(() => WaffleNavHost.select(["sym"], "sym")); await wait(200); assert.equal(await picked(), "a", "control"); await begin(); await inPage(() => WaffleNavHost.select(["sym"], "sym")); await click(await inPage(() => { const i = WaffleNavHost.doc().items.find(i => i.id === "sym"); return WaffleSchObjects.entryPoint(i, i.entries[1]); })); await wait(200);
      assert.equal(await picked(), name === "Select" ? "b" : "a", name); await key("Escape"); await key("Escape");
    }
  });
  await check("press: a click in a mode does not tick the to-do row under it", async () => {
    const done = () => inPage(() => !!WaffleNavHost.doc().items.find(i => i.id === "t").widget.state.rows[0].done);
    await sheetWith([]); await inPage(() => { const h = WaffleNavHost, i = {...WaffleSheetWidgets.make("todo", [5, 5], {argument:"Check"}), id:"t"}; h.edit(() => h.doc().items.push(i), "x", [i]); }); await wait(500);
    let spot; for (let y = 5; y < 19 && !spot; y += 1) for (let x = 5; x < 9 && !spot; x += 1) { await click([x, y]); if (await done()) spot = [x, y]; }
    assert.ok(spot, "control: a click ticks it"); await act("undo", 300); assert.equal(await done(), false);
    for (const [name, begin] of Object.entries(SHEET_MODES)) { await act("select"); await inPage(() => WaffleNavHost.select([])); await begin(); await click(spot); await wait(200); assert.equal(await done(), false, name); await key("Escape"); await key("Escape"); }
  });
  // What ends with the project, and what goes on in another document of it.
  const present = () => inPage(async () => { await WaffleLazy.need("WaffleDocsFamily"); globalThis.__ended = 0; await WaffleDocsFamily.present({kind:"views", unit:"view", step() {}, end() { __ended++; }}); });
  const presenting = () => inPage(() => !!WaffleNavHost.panHeld()), viewing = {"a presentation":[present, presenting], Annotate:[() => act("comment-mode", 400), annotateOn]};
  const MODES = {...viewing, "the lasso":[() => act("lasso-select", 150), lassoOn], "Pin Swap":[() => act("pin-swap", 200), () => inPage(() => __added("swap").live())],
    "the channel picker":[async () => { await setup([], [], "schematic"); await inPage(async () => { await WaffleLazy.need("WaffleSchChannels"); WaffleSchChannels.startPicker(); }); }, () => inPage(() => WaffleSchChannels.active())]};
  for (const [name, [begin, on]] of Object.entries(viewing)) await check("press: " + name + " goes on in another document", async () => {
    await setup([VIA]); await begin(); await wait(200); await inPage(() => { const h = WaffleNavHost; h.selectDocument(h.project().documents.find(d => d.kind === "schematic").id); }); await wait(250); assert.equal(await on(), true); await key("Escape"); await wait(200); assert.equal(await on(), false);
  });
  for (const [name, [begin, on]] of Object.entries(MODES)) await check("press: " + name + " ends when another project opens", async () => {
    await setup(PAIR); await begin(); await wait(200); assert.equal(await on(), true, "control");
    await inPage(() => WaffleNavHost.replaceProject(Waffle.project("Other", []), {force:true, copy:true})); await wait(250); assert.equal(await on(), false);
  });
  await check("press: a mode ends when Undo takes back the opening of a project", async () => {
    for (const name of ["Annotate", "the lasso", "Pin Swap"]) {
      await setup([VIA]); const first = await inPage(() => WaffleNavHost.project().id), [begin, on] = MODES[name];
      await inPage(() => WaffleNavHost.replaceProject(Waffle.project("Second", []), {force:true, copy:true})); await inPage(() => { const h = WaffleNavHost; h.selectDocument(h.project().documents.find(d => d.kind === "pcb").id); }); await wait(200);
      await begin(); assert.equal(await on(), true, "control: " + name); await act("undo", 300); assert.equal(await inPage(() => WaffleNavHost.project().id), first, "control"); assert.equal(await on(), false, name);
    }
  });
  await check("press: a mode ends when another open project comes to the front", async () => {
    await setup(PAIR); await inPage(async () => { const h = WaffleNavHost; globalThis.__first = h.activeProjectId(); await h.openProject(Waffle.clone(h.project()), {copy:true, dirty:false, forceNewSlot:true}); }); await wait(300);
    const front = () => inPage(async () => { const h = WaffleNavHost, was = h.activeProjectId(); await h.activateProject(__first); __first = was; });
    for (const [name, [begin, on]] of Object.entries(MODES)) { if (/picker/.test(name)) continue; await act("select"); await begin(); await wait(200); assert.equal(await on(), true, "control: " + name); await front(); await wait(300); assert.equal(await on(), false, name); }
  });
  const hint = async () => {
    const b = await inPage(() => { const n = [...document.querySelectorAll("#tools button")].find(x => x.getClientRects().length), r = n.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
    await page.mouse.move(b[0] - 3, b[1] + 200); await page.mouse.move(b[0] - 3, b[1]); await page.mouse.move(...b); await page.locator("#waffle-tooltip").waitFor({state:"visible"}); await inPage(() => WaffleNavHost.canvas().focus());
    assert.ok(await page.locator("#waffle-tooltip").isVisible(), "control: the hint shows");
  };
  const hinted = async () => { await hint(); await key("Escape", 250); assert.equal(await page.locator("#waffle-tooltip").isVisible(), false, "the hint hides with the same press"); };
  await check("escape: a tooltip costs no press over a selection", async () => { await setup([VIA], ["v"]); await hinted(); assert.equal(await selected(), ""); });
  await check("escape: a tooltip costs no press over a route", async () => {
    await OPS.single.start(true); await hinted(); assert.equal(await inPage(() => !!WaffleNavHost.liveTool()), false, "the first press ends the route"); assert.equal(await tool(), "route");
    await key("Escape"); assert.equal(await tool(), "select", "the second leaves the tool");
  });
  await check("escape: a tooltip hides with the lasso", async () => { await setup([VIA]); await act("lasso-select", 150); await hinted(); assert.equal(await lassoOn(), false); });
  // Each stays through a dialog that has the focus, and through the end of a tool taken up after it.
  const BESIDE = {
    "a pin swap":{start:async () => { await setup(PAIR); await act("pin-swap", 200); assert.match(await status(), /swap/i, "control: the swap is on"); }, on:swapOn},
    "a bus tuning preview":{start:async () => { await setup(SKEWED, ["d0", "d1"]); await act("bus-tune-group", 400); assert.equal(await tuning(), 1, "control: " + await status()); }, on:async () => !!await tuning(), tool:true}
  };
  for (const [name, o] of Object.entries(BESIDE)) await check("escape: a dialog with the focus closes before " + name, async () => {
    await o.start(); await act("shortcuts", 500); const box = page.locator("dialog[open]"); await box.first().waitFor(); await key("Escape", 300);
    assert.equal(await box.count(), 0, "the dialog closes"); assert.equal(await o.on(), true, "and nothing else ends");
    if (o.tool) { await act("measure", 150); await key("Escape"); assert.equal(await tool(), "select", "the newer tool ends first"); assert.equal(await o.on(), true); }
    await inPage(() => WaffleNavHost.canvas().focus()); await key("Escape"); assert.equal(await o.on(), false);
  });

  // ------------------------------------------------------------ a cancelled drag and what was predicted from it
  // The object comes to rest on J2's pads: the pause before the drop previews the clash. A region's is
  // the check made ahead of the drop, a part's the check of the board as it is while its tracks follow (drc-view.js).
  const PATCH = {...REGION, points:[[48, 28], [52, 28], [52, 32], [48, 32]]};
  const RESTS = {region:{id:"g", from:[50, 30], to:[40, 17]}, part:{id:"j1", from:[20, 15], to:[39.5, 15]}};
  const predicted = () => inPage(() => ({shown:(WaffleDRCView.precommitPreview() || WaffleDRCView.violations(WaffleNavHost.currentId())).length, held:WaffleNavHost.drag()?.kind || null,
    timers:WaffleAdaptiveSensors.activeTimerCount(), pauses:Object.keys(WaffleAdaptive.timing.buckets()).filter(k => k.startsWith("drag.pause"))}));
  let rest;
  const clash = async (what = "part", cdp = null) => {
    rest = RESTS[what];
    await setup([part("j1", "J1", 20, 15), part("j2", "J2", 40, 15, {1:"X", 2:"Y", 3:"Z", 4:"W", 5:"V", 6:"U"}), PATCH]);
    const was = await point(rest.id);
    await inPage(() => { WaffleAdaptive.setTestEnabled(true); WaffleAdaptive.clear("all", {includeDomains:true}); }); await act("drc", 400); await inPage(id => { WaffleNavHost.canvas().focus(); WaffleNavHost.select([id], id); }, rest.id); await wait(300);
    assert.equal((await predicted()).shown, 0, "control: the board is clean");
    const from = await at(rest.from), to = await at(rest.to), along = k => from.map((v, i) => v + (to[i] - v) * k);
    if (cdp) { const touch = (type, p) => cdp.send("Input.dispatchTouchEvent", {type, touchPoints:[{id:1, x:p[0], y:p[1]}]}); await touch("touchStart", from); await wait(650); for (const k of [.3, .6, .9, 1]) { await touch("touchMove", along(k)); await wait(40); } }
    else { await page.mouse.move(...from); await page.mouse.down(); await page.mouse.move(...to, {steps:6}); }
    await page.waitForFunction(what => what === "region" ? WaffleDRCView.precommitPreview()?.length : WaffleDRCView.violations(WaffleNavHost.currentId()).length, what, {timeout:4000});
    assert.equal((await predicted()).held, "move", "control: it is in the hand"); rest.was = was;
  };
  const gone = async where => { assert.deepEqual(await predicted(), {shown:0, held:null, timers:0, pauses:[]}, where); assert.equal(await point(rest.id), rest.was, where + ": back in its place"); };
  const PREDICTED = {Escape:() => key("Escape", 0), "a lost pointer":() => lose("lostpointercapture"), "a cancelled pointer":() => lose("pointercancel")};
  for (const what of Object.keys(RESTS)) for (const [how, cancel] of Object.entries(PREDICTED)) await check("escape: predictions end with a drag of a " + what + " cancelled by " + how, async () => {
    await clash(what); await cancel(); await gone("at once"); await wait(500); await page.mouse.up(); await wait(200); await gone("after the button is let go");
  });
  await check("escape: predictions end with a cancelled touch", async () => {
    const cdp = await page.context().newCDPSession(page); await clash("part", cdp); await cdp.send("Input.dispatchTouchEvent", {type:"touchCancel", touchPoints:[]}); await wait(30); await gone("at once"); await wait(400); await gone("later"); await cdp.detach();
  });
  await check("escape: with violation details open, Escape cancels the drag and its predictions", async () => {
    await clash(); await inPage(() => { const h = WaffleNavHost; WaffleDRCInspector.open(h, WaffleDRCView.violations(h.currentId())[0]); });
    const open = () => page.locator(".drc-insp").count(); assert.ok(await open(), "control: the details are open");
    await key("Escape", 0); await gone("at once"); assert.ok(await open(), "the details stay"); await page.mouse.up(); await wait(200); await gone("after the button is let go");
    await inPage(() => WaffleNavHost.canvas().focus()); await key("Escape"); assert.equal(await open(), 0, "the next press closes them");
  });
  await inPage(() => { WaffleAdaptive.setTestEnabled(false); });

  // ------------------------------------------------------------ what an operation reads out, in the board's unit (last: undo history, which the checks above count, holds 500 steps)
  const tune = (action, from, to, more = async () => {}) => async () => {
    await setup([track("a", "D0", [[10, 5], [40, 5]]), track("p", "USB_P", [[10, 20], [40, 20]]), track("n", "USB_N", [[10, 20.4], [30, 20.4], [31, 21.4], [32, 20.4], [40, 20.4]])]);
    await page.evaluate(() => { const h = WaffleNavHost, d = h.doc(); h.edit(() => { d.lengthTuning = {version:1, groups:[{name:"G", members:["D0", "USB_P", "USB_N"], tolerance:.1, target:45}], targets:{"group:G":45}}; }, undefined, [{doc:d, items:[], fields:true}]); });
    await act(action, 200); await click(from); await move(to); await more();
  };
  // A placed meander, selected; its outline's handles are where meanderGrips says.
  const meander = more => tune("length-tune", [12, 5], [30, 5.5], async () => {
    await click([30, 5.5]); await act("select");
    await page.evaluate(() => { const h = WaffleNavHost, L = WaffleLength, m = L.meanders(h.doc())[0], ids = L.meanderItems(h.doc(), m).map(i => i.id); h.select(ids, ids[0]); }); await wait(100);
    await more();
  });
  const grip = (name, by) => meander(async () => {
    const p = await page.evaluate(name => WaffleLength.meanderGrips(WaffleNavHost.doc(), WaffleLength.meanders(WaffleNavHost.doc())[0].id).handles.find(h => h.name === name).at, name);
    await move(p); await page.mouse.down(); await move([p[0] + by[0], p[1] + by[1]]);
  });
  const READS = {
    ...Object.fromEntries(Object.entries(OPS).filter(([op]) => !/wire|schematic/.test(op)).map(([op, o]) => [op, () => o.start(true)])),
    "length tuning":tune("length-tune", [12, 5], [22, 5.5]), "pair tuning":tune("length-tune-pair", [12, 20], [20, 20.5]), "skew tuning":tune("length-tune-skew", [12, 20], [20, 20.5]),
    "phase tuning":tune("length-tune-phase", [12, 20.4], [38, 20.4]), "meander span":grip("end", [-6, 0]), "meander amplitude":grip("amplitude", [0, .6]),
    "meander regenerated with no room":meander(async () => {
      await page.evaluate(() => { const h = WaffleNavHost, d = h.doc(), walls = [5.7, 4.3].map(y => ({id:"w" + y, kind:"track", layer:"Top", width:.2, net:"X", points:[[9, y], [41, y]]})); h.edit(() => { d.items.push(...walls); }, undefined, walls); });
      await act("meander-regenerate", 300);
    }),
    // Beside the last of a row: the smart guides give the gaps, then the assembly spacing rule what is left.
    "a part moved":async () => {
      await setup([part("j1", "J1", 8, 10), part("j2", "J2", 17, 10), part("j3", "J3", 34, 10)], ["j3"]);
      await page.evaluate(async () => { await WaffleLazy.need(["WaffleDFA", "WaffleGuides", "WaffleRules"]); const h = WaffleNavHost, d = h.doc();
        h.edit(() => WaffleRules.store(d, h.project(), {...WaffleRules.migrate(WaffleRules.defaults()), list:[WaffleDFA.defaultRule({defaultGap:3, matrix:[]})]}), undefined, h.touchedAll); });
      await move([34, 10]); await page.mouse.down(); await move([26, 10]); await wait(60); await move([18.5, 10]);
    }
  };
  await check("what is drawn and said during an operation has its lengths in the board's unit", async () => {
    const said = {};
    try {
      for (units of ["mm", "mil"]) for (const [op, start] of Object.entries(READS)) {
        await inPage(() => { const P = CanvasRenderingContext2D.prototype, draw = globalThis.__fillText ||= P.fillText; globalThis.__drawn = []; P.fillText = function (text, ...at) { __drawn.push(String(text)); return draw.call(this, text, ...at); }; });
        await start(); await wait(120);
        (said[op] ||= {})[units] = [...await inPage(() => __drawn), await status(), ...await page.locator(".timing-hud-line").filter({visible:true}).allTextContents()];
        await page.mouse.up(); await key("Escape"); await key("Escape");
      }
    } finally { units = "mm"; await inPage(() => { if (globalThis.__fillText) CanvasRenderingContext2D.prototype.fillText = __fillText; }); }
    // A fraction read on both boards was not converted. (Zero is the same in both; picoseconds, degrees and ohms are no lengths.)
    const lengths = texts => new Set(texts.flatMap(t => t.match(/(?<![\w.])\d+\.\d+(?!\d| ?(?:ps|°|Ω))/g) || []).filter(Number));
    const wrong = Object.entries(said).flatMap(([op, {mm, mil}]) => { const before = lengths(mm); return [...new Set(mil)].filter(t => /\d ?mm\b/.test(t) || [...lengths([t])].some(n => before.has(n))).map(t => op + ": " + t); });
    assert.deepEqual(wrong, []);
    for (const [op, {mil}] of Object.entries(said)) assert.ok(mil.some(t => /\d mil\b/.test(t)), "control: " + op + " reads out a length: " + [...new Set(mil)].join(" | "));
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
