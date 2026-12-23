"use strict";

// PCB drag re-routing regression tests:
// 1. Mid-drag load: WaffleLazy.need("WaffleRouter") starts on drag intent; when it finishes
//    mid-drag, drag.reroute attaches at the current delta and commits cleanly on drop.
// 2. Drop before load: endDrag awaits WaffleRouter before finalizing, guards re-entrant
//    pointermove / lostpointercapture, emits one move-end, and records one undo step.
// 3. Fallback when loading fails: attached track ends stretch to follow the moved pads/vias
//    in a single undo step without throwing.
// 4. Warm pickup: transfer only a verified world, before any drag geometry changes.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const APP_URL = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;

async function setupBoardPage(browser, {holdRouter = false, failRouter = false, warmRouter = false} = {}) {
  const context = await browser.newContext({viewport: {width: 1280, height: 880}, reducedMotion: "reduce"});
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(15000);
  await page.goto(APP_URL);
  await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
  await page.waitForFunction(() => globalThis.WaffleNavHost && globalThis.WaffleLazy && !WaffleNavHost.isStarter?.());

  const coords = await page.evaluate(async ({holdRouter, failRouter, warmRouter}) => {
    const h = WaffleNavHost;
    await WaffleLazy.need(["WaffleUndoStore", "WaffleCamera", "WaffleCanvasInput"]);
    if (globalThis.WaffleRouter) throw Error("Expected WaffleRouter to still be cold.");
    const def = {
      id: "d2",
      name: "D2",
      prefix: "U",
      footprint: {
        name: "D2",
        shapes: [],
        pads: [
          {number: "1", x: -1, y: 0, w: .8, h: .8, shape: "rect", layer: "Top"},
          {number: "2", x: 1, y: 0, w: .8, h: .8, shape: "rect", layer: "Top"}
        ]
      }
    };
    const board = Waffle.sheet("pcb", "Board");
    board.grid = .25;
    board.outline = [[-15, -10], [10, -10], [10, 10], [-15, 10]];
    board.items = [
      {id: "U1", kind: "part", def: "d2", ref: "U1", x: 0, y: 0, angle: 0, pinNets: {1: "A", 2: "B"}},
      {id: "t1", kind: "track", net: "A", layer: "Top", width: .25, points: [[-1, 0], [-4, 0], [-8, 0]]},
      {id: "v1", kind: "via", net: "A", x: -8, y: 0, diameter: .6, drill: .3, layer: "Multi"},
      {id: "wall", kind: "track", net: "C", layer: "Top", width: .25, points: [[-3.5, 1.2], [-3.5, 6]]}
    ];
    const project = Waffle.project("Cold drag", [def]);
    project.documents = [board];
    await h.replaceProject(project, {copy: true, force: true});
    await h.prepareLaunch();
    h.setLayer("Top");
    h.view().fit(h.doc(), h.defs(), "board");
    h.redraw();

    if (holdRouter) {
      const head = document.head, append = head.append.bind(head), held = [];
      const routerFiles = new Set(["packages/pcb-routing/router.js", "packages/pcb-routing/diffpair.js", "packages/pcb-routing/route-feel.js", "packages/pcb-routing/drag-reroute.js"]);
      head.append = (...nodes) => {
        for (const node of nodes) {
          if (node.tagName === "SCRIPT" && routerFiles.has(node.getAttribute("src"))) held.push(node);
          else append(node);
        }
      };
      globalThis.releaseRouterScripts = () => {
        delete head.append;
        append(...held);
      };
    }

    if (failRouter) {
      const origNeed = WaffleLazy.need;
      globalThis.WaffleLazy = Object.freeze({
        ...WaffleLazy,
        need(names, options) {
          const list = Array.isArray(names) ? names : [names];
          if (list.includes("WaffleRouter")) return Promise.reject(Error("offline"));
          return origNeed(names, options);
        }
      });
    }

    if (warmRouter) {
      WafflePower.setMode("off");
      await WaffleLazy.need("WaffleRouter");
      h.edit(() => { h.doc().name = "Routing board"; });
      const router = WaffleRouter;
      globalThis.WaffleRouter = Object.freeze({...router, world(...args) {
        return globalThis.pickupWorld = router.world(...args);
      }});
    }

    globalThis.__moveEnds = 0;
    h.on("move-end", () => { globalThis.__moveEnds++; });

    const rect = h.canvas().getBoundingClientRect();
    const toScreen = p => {
      const [x, y] = h.view().worldToScreen(p);
      return [rect.left + x, rect.top + y];
    };
    return {
      start: toScreen([1, 0]),
      target: toScreen([1, 3]),
      historyCount: h.undoSteps().history.length
    };
  }, {holdRouter, failRouter, warmRouter});

  return {context, page, errors, coords};
}

async function coldDragReroute(browser) {
  // 1. Router finishes loading mid-drag
  {
    const {context, page, errors, coords} = await setupBoardPage(browser, {holdRouter: true});
    try {
      await page.mouse.move(...coords.start);
      await page.mouse.down();
      assert.equal(await page.evaluate(() => WaffleLazy.pending("WaffleRouter") && !globalThis.WaffleRouter), true,
        "WaffleRouter loading starts immediately when PCB part drag begins");
      await page.mouse.move(...coords.target, {steps: 4});
      const mid = await page.evaluate(() => ({
        u1: WaffleNavHost.doc().items.find(i => i.id === "U1"),
        t1: WaffleNavHost.doc().items.find(i => i.id === "t1"),
        reroute: !!WaffleNavHost.drag()?.reroute
      }));
      assert.ok(Math.abs(mid.u1.y - 3) < 0.3, "U1 moves while router is still loading");
      assert.equal(mid.reroute, false, "reroute session is not attached before router loads");
      assert.deepEqual(mid.t1.points, [[-1, 0], [-4, 0], [-8, 0]], "track remains untouched until router attaches");

      await page.evaluate(() => releaseRouterScripts());
      await page.waitForFunction(() => !!globalThis.WaffleRouter && !!WaffleNavHost.drag()?.reroute);
      await page.mouse.up();
      await page.waitForFunction(() => !WaffleNavHost.editInProgress());

      const after = await page.evaluate(() => ({
        u1: WaffleNavHost.doc().items.find(i => i.id === "U1"),
        t1: WaffleNavHost.doc().items.find(i => i.id === "t1"),
        moveEnds: globalThis.__moveEnds,
        historyCount: WaffleNavHost.undoSteps().history.length
      }));
      assert.equal(after.moveEnds, 1, "mid-drag attach emits one move-end");
      assert.equal(after.historyCount, coords.historyCount + 1, "mid-drag attach records one undo step");
      assert.ok(Math.hypot(after.t1.points[0][0] - (-1), after.t1.points[0][1] - after.u1.y) < 1e-4,
        "rerouted track starts at moved pad 1");
      assert.deepEqual(after.t1.points.at(-1), [-8, 0], "rerouted track stays anchored at via");
      assert.ok(after.t1.points.length > 2, "rerouted track routes around obstacle: " + JSON.stringify(after.t1.points));

      await page.evaluate(() => WaffleNavHost.act("undo"));
      const undone = await page.evaluate(() => ({
        u1: WaffleNavHost.doc().items.find(i => i.id === "U1"),
        t1: WaffleNavHost.doc().items.find(i => i.id === "t1")
      }));
      assert.equal(undone.u1.x, 0);
      assert.equal(undone.u1.y, 0);
      assert.deepEqual(undone.t1.points, [[-1, 0], [-4, 0], [-8, 0]], "one undo restores both U1 and t1");
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }

  // 1b. A turn while the router loads waits for it, so the tracks follow the turned pads. So does a drop after the turn
  for (const dropFirst of [false, true]) {
    const {context, page, errors, coords} = await setupBoardPage(browser, {holdRouter: true});
    try {
      await page.mouse.move(...coords.start);
      await page.mouse.down();
      await page.mouse.move(...coords.target, {steps: 4});
      await page.evaluate(() => WaffleLazy.need("WafflePCBEdit"));
      await page.keyboard.press("Space");
      if (dropFirst) await page.mouse.up();
      await page.evaluate(() => releaseRouterScripts());
      if (!dropFirst) {
        await page.waitForFunction(() => !!WaffleNavHost.drag()?.reroute && WaffleNavHost.doc().items.find(i => i.id === "U1").angle === 270);
        await page.mouse.up();
      }
      await page.waitForFunction(() => !WaffleNavHost.editInProgress());
      const after = await page.evaluate(() => {
        const h = WaffleNavHost, part = h.doc().items.find(i => i.id === "U1");
        return {angle: part.angle, pad: Waffle.pins(part, h.defs().get(part.def), "pcb")[0].at, end: h.doc().items.find(i => i.id === "t1").points[0], steps: h.undoSteps().history.length};
      });
      assert.equal(after.angle, 270, "dropped before the router loaded: " + dropFirst);
      assert.ok(Math.hypot(after.end[0] - after.pad[0], after.end[1] - after.pad[1]) < 1e-4, "the track ends on the turned pad: " + JSON.stringify(after));
      assert.equal(after.steps, coords.historyCount + 1);
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }

  // A menu action and a shortcut queued while a move finishes belong to the board being moved.
  {
    const {context, page, errors, coords} = await setupBoardPage(browser, {holdRouter: true});
    try {
      await page.evaluate(() => {
        const h = WaffleNavHost;
        h.edit(() => h.project().documents.push(Waffle.sheet("pcb", "Second")));
      });
      for (const change of [true, false]) {
        await page.mouse.move(...coords.start);
        await page.mouse.down();
        await page.mouse.move(...coords.target, {steps: 4});
        await page.mouse.up();
        const result = await page.evaluate(async change => {
          const h = WaffleNavHost, [first, second] = h.project().documents;
          if (!h.drag()?.finishing) throw Error("Expected a pending drop");
          let ran = false;
          h.registerAction("queued-action", () => { ran = true; });
          const commands = [h.act("queued-action"), h.executeKey("grid-next")];
          const target = change ? second : first, grid = target.grid;
          if (change) h.selectDocument(second.id);
          else releaseRouterScripts();
          await Promise.all(commands);
          if (h.doc() !== target) throw Error("Unexpected board after drop");
          h.selectDocument(first.id);
          if (change) h.act("undo"); // the drop landed as its board was left
          return {ran, changed: grid !== target.grid};
        }, change);
        assert.deepEqual(result, {ran: !change, changed: !change}, "queued commands after board switch: " + change);
      }
      assert.deepEqual(errors, []);
    } finally { await context.close(); }
  }

  // 2. Drop before WaffleRouter finishes loading + re-entrant pointer/capture races
  {
    const {context, page, errors, coords} = await setupBoardPage(browser, {holdRouter: true});
    try {
      await page.mouse.move(...coords.start);
      await page.mouse.down();
      await page.mouse.move(...coords.target, {steps: 4});
      await page.mouse.up();

      const pendingDrop = await page.evaluate(() => {
        const d = WaffleNavHost.drag();
        const canvas = WaffleNavHost.canvas();
        // Simulate browser lostpointercapture, stray pointermove, and re-entrant pointerdown while finalizing.
        if (d?.id != null) {
          canvas.dispatchEvent(new PointerEvent("lostpointercapture", {pointerId: d.id, bubbles: true}));
          canvas.dispatchEvent(new PointerEvent("pointermove", {
            pointerId: d.id, clientX: 10, clientY: 10, bubbles: true
          }));
          canvas.dispatchEvent(new PointerEvent("pointerdown", {
            pointerId: d.id + 1, button: 0, buttons: 1, clientX: 10, clientY: 10, bubbles: true
          }));
        }
        return {
          sameDrag: WaffleNavHost.drag() === d,
          inProgress: WaffleNavHost.editInProgress(),
          finishing: !!d?.finishing,
          cancelled: !!d?.cancelled,
          moveEnds: globalThis.__moveEnds
        };
      });
      assert.equal(pendingDrop.sameDrag, true, "re-entrant pointerdown does not clobber finishing drag");
      assert.equal(pendingDrop.inProgress, true);
      assert.equal(pendingDrop.finishing, true);
      assert.equal(pendingDrop.cancelled, false, "lostpointercapture does not cancel a finishing drop");
      assert.equal(pendingDrop.moveEnds, 0);

      await page.evaluate(() => releaseRouterScripts());
      await page.waitForFunction(() => !WaffleNavHost.editInProgress());

      const after = await page.evaluate(() => ({
        u1: WaffleNavHost.doc().items.find(i => i.id === "U1"),
        t1: WaffleNavHost.doc().items.find(i => i.id === "t1"),
        moveEnds: globalThis.__moveEnds,
        historyCount: WaffleNavHost.undoSteps().history.length
      }));
      assert.equal(after.moveEnds, 1, "deferred drop emits one move-end");
      assert.equal(after.historyCount, coords.historyCount + 1, "deferred drop records one undo step");
      assert.ok(Math.abs(after.u1.y - 3) < 0.3);
      assert.ok(Math.hypot(after.t1.points[0][0] - (-1), after.t1.points[0][1] - after.u1.y) < 1e-4,
        "deferred drop reroutes track to moved pad 1");
      assert.deepEqual(after.t1.points.at(-1), [-8, 0]);
      assert.ok(after.t1.points.length > 2, "deferred drop routes around obstacle: " + JSON.stringify(after.t1.points));

      await page.evaluate(() => WaffleNavHost.act("undo"));
      const undone = await page.evaluate(() => ({
        u1: WaffleNavHost.doc().items.find(i => i.id === "U1"),
        t1: WaffleNavHost.doc().items.find(i => i.id === "t1")
      }));
      assert.equal(undone.u1.y, 0);
      assert.deepEqual(undone.t1.points, [[-1, 0], [-4, 0], [-8, 0]], "one undo restores deferred drop");
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }

  // 3. Fallback to stretching attached track ends when WaffleLazy.need("WaffleRouter") fails
  {
    const {context, page, errors, coords} = await setupBoardPage(browser, {failRouter: true});
    try {
      await page.mouse.move(...coords.start);
      await page.mouse.down();
      await page.mouse.move(...coords.target, {steps: 4});
      await page.mouse.up();
      await page.waitForFunction(() => !WaffleNavHost.editInProgress());

      const after = await page.evaluate(() => ({
        routerLoaded: !!globalThis.WaffleRouter,
        u1: WaffleNavHost.doc().items.find(i => i.id === "U1"),
        t1: WaffleNavHost.doc().items.find(i => i.id === "t1"),
        moveEnds: globalThis.__moveEnds,
        historyCount: WaffleNavHost.undoSteps().history.length,
        status: document.getElementById("status")?.textContent || ""
      }));
      assert.equal(after.routerLoaded, false);
      assert.equal(after.moveEnds, 1, "fallback drop emits one move-end");
      assert.equal(after.historyCount, coords.historyCount + 1, "fallback drop records one undo step");
      assert.ok(Math.abs(after.u1.y - 3) < 0.3);
      assert.deepEqual(after.t1.points, [[-1, after.u1.y], [-4, 0], [-8, 0]],
        "fallback stretches only the attached pad end");
      assert.match(after.status, /stretched/i);

      await page.evaluate(() => WaffleNavHost.act("undo"));
      const undone = await page.evaluate(() => ({
        u1: WaffleNavHost.doc().items.find(i => i.id === "U1"),
        t1: WaffleNavHost.doc().items.find(i => i.id === "t1")
      }));
      assert.equal(undone.u1.y, 0);
      assert.deepEqual(undone.t1.points, [[-1, 0], [-4, 0], [-8, 0]], "one undo restores fallback stretch");
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }

  // 4. A warm world is transferred before motion. Undo and a pending geometry edit
  // must not let a previous world, or the active scene, supply a later gesture.
  {
    const {context, page, errors, coords} = await setupBoardPage(browser, {warmRouter: true});
    try {
      const pickUp = async () => {
        await page.evaluate(() => { globalThis.pickupWorld = null; });
        await page.mouse.move(...coords.start);
        await page.mouse.down();
        await page.waitForFunction(() => !!globalThis.pickupWorld);
      };
      await pickUp();
      await page.mouse.move(...coords.target);
      const live = await page.evaluate(() => {
        const h = WaffleNavHost, s = h.drag().reroute, world = pickupWorld;
        globalThis.firstDragWorld = world;
        const shared = WaffleRouter.world(h.doc(), h.defs(), {revision:h.revision(), project:h.project()});
        return {usedPrewarm:s.world === world, exclusive:s.world !== shared, connections:s.state.connections};
      });
      assert.deepEqual(live, {usedPrewarm:true, exclusive:true, connections:1});
      await page.keyboard.press("Escape");
      await page.mouse.up();
      await pickUp();
      assert.equal(await page.evaluate(() => pickupWorld !== firstDragWorld), true,
        "the finished preview's world is no longer in the shared cache");
      await page.mouse.move(...coords.target);
      await page.evaluate(() => { globalThis.firstDragWorld = pickupWorld; });
      await page.mouse.up();
      const dropped = await page.evaluate(() => {
        const h = WaffleNavHost, u1 = h.doc().items.find(i => i.id === "U1"), track = h.doc().items.find(i => i.id === "t1");
        return {y:u1.y, ends:[track.points[0], track.points.at(-1)], steps:h.undoSteps().history.length};
      });
      assert.deepEqual(dropped, {y:3, ends:[[-1, 3], [-8, 0]], steps:coords.historyCount + 1});
      await page.evaluate(() => WaffleNavHost.act("undo"));
      await pickUp();
      assert.equal(await page.evaluate(() => pickupWorld !== firstDragWorld), true);
      const restored = await page.evaluate(() => {
        return WaffleNavHost.doc().items.find(i => i.id === "t1").points;
      });
      assert.deepEqual(restored, [[-1, 0], [-4, 0], [-8, 0]], "Undo restores the original track");
      await page.evaluate(() => {
        const h = WaffleNavHost, track = h.doc().items.find(i => i.id === "t1");
        track.points = [[-2, 0], [-4, 0], [-8, 0]];
        WaffleUndoStore.touch(h.project(), {doc:h.doc(), items:[track]});
      });
      await page.mouse.move(...coords.target);
      const changed = await page.evaluate(() => {
        const s = WaffleNavHost.drag().reroute;
        return {usedPrewarm:s.world === pickupWorld, connections:s.state.connections};
      });
      assert.deepEqual(changed, {usedPrewarm:false, connections:0});
      await page.keyboard.press("Escape");
      await page.mouse.up();
      assert.deepEqual(errors, []);
    } finally {
      await context.close();
    }
  }

  console.log("PASS PCB drag reroute: mid-drag load, deferred drop, stretch fallback, and verified warm pickup");
}

if (require.main === module) {
  require("../support/standalone-chromium.cjs")({channel: "chrome"}, coldDragReroute, error => {
    console.error(error);
    process.exitCode = 1;
  });
}
module.exports = coldDragReroute;
