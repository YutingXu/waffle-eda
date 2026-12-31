"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

async function finish(browser) {
  const page = await browser.newPage({viewport:{width:1280,height:880}});
  try {
    await page.goto(pathToFileURL(path.join(__dirname,"../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    const [start, end] = await page.evaluate(async () => {
      const host = WaffleNavHost, project = Waffle.project("Wire finish", []), sheet = Waffle.sheet("schematic", "Circuit");
      sheet.grid = 1;
      sheet.items.push({id:Waffle.id(),kind:"wire",points:[[20,-25],[20,-40]]});
      project.documents = [sheet];
      await host.replaceProject(project, {copy:true,force:true});
      await host.prepareLaunch();
      WaffleKeymap.setPreset("altium");
      const rect = host.canvas().getBoundingClientRect();
      return [[15,-30],[20,-30]].map(p => {
        const [x,y] = host.view().worldToScreen(p);
        return [rect.left+x,rect.top+y];
      });
    });
    await page.locator("#canvas").focus();
    await page.mouse.move(...start);
    await page.keyboard.press("Control+w");
    await page.waitForFunction(() => WaffleNavHost.tool() === "route");
    // Count requests for the full sheet's net names that the finishing click makes before the wire
    // edit reaches the model. Only calls made while the click's pointer events are dispatched count:
    // background work (an idle Insights pass, the inspector refreshing after a lazy module loads)
    // reads the sheet's nets on its own schedule, which is not the completion path.
    await page.evaluate(() => {
      const sheet = WaffleNavHost.doc(), original = Waffle.sheetNets;
      let beforeCommit = 0;
      Waffle.sheetNets = (...args) => {
        const input = /^(pointer|mouse|click)/.test(globalThis.event?.type || "");
        if (input && args[1] === sheet && sheet.items.length === 1) beforeCommit++;
        return original(...args);
      };
      globalThis.finishNetProbe = () => { Waffle.sheetNets = original; return beforeCommit; };
    });
    await page.mouse.click(...end);
    const netLookups = await page.evaluate(() => globalThis.finishNetProbe());

    const items = () => page.evaluate(() => WaffleNavHost.doc().items.map(item => item.kind));
    assert.deepEqual(await items(), ["wire","wire","junction"]);
    assert.equal(await page.evaluate(() => WaffleNavHost.tool()), "select", "a finished Ctrl+W wire returns to Select");
    await page.evaluate(() => WaffleNavHost.act("undo"));
    assert.deepEqual(await items(), ["wire"]);
    assert.equal(netLookups, 0, "schematic wire completion only needs to know whether the endpoint touches a wire");
    console.log("PASS Ctrl+W finishes the schematic wire, returns to Select, and undoes as one edit");

    // Issue #379 (Option A): interactive wire tool snaps onto a dynamic connector's body edge on
    // 1.0 mm, 0.5 mm, and snap-OFF sheets (including rotated/mirrored), auto-commits the wire on
    // click, creates the pin in one undo step, and Undo/Redo revert and restore both cleanly.
    const dynCases = [
      {label: "1.0 mm grid", grid: 1.0, snapGridOn: true, angle: 0, mirror: false, start: [15, 34], probe: [27.6, 34.2], expect: [27.92, 34], side: "left"},
      {label: "0.5 mm grid rotated+mirrored", grid: 0.5, snapGridOn: true, angle: 90, mirror: true, start: [35, 22], probe: [35.1, 31.7], expect: [35, 31.92], side: "right"},
      {label: "snap OFF", grid: 1.0, snapGridOn: false, angle: 0, mirror: false, start: [15, 35.37], probe: [27.6, 35.37], expect: [27.92, 35.37], side: "left"}
    ];
    for (const tc of dynCases) {
      const [sStart, sProbe] = await page.evaluate(async c => {
        await WaffleLazy.need("WaffleDynamicSymbol");
        const host = WaffleNavHost, project = Waffle.project("DynSnap", []), sheet = Waffle.sheet("schematic", "Sheet");
        sheet.grid = c.grid;
        sheet.electricalGrid = 1.016;
        if (!c.snapGridOn) sheet.snapGridOn = false;
        project.documents = [sheet];
        const {part} = WaffleDynamicSymbol.place(project, sheet, [33, 37]);
        part.angle = c.angle;
        if (c.mirror) part.mirror = true;
        await host.replaceProject(project, {copy: true, force: true});
        await host.prepareLaunch();
        host.view().zoom(0.35);
        const rect = host.canvas().getBoundingClientRect();
        return [c.start, c.probe].map(p => {
          const [x, y] = host.view().worldToScreen(p);
          return [rect.left + x, rect.top + y];
        });
      }, tc);

      await page.evaluate(() => WaffleNavHost.setTool("route"));
      await page.locator("#canvas").focus();
      await page.mouse.move(...sStart);
      await page.mouse.click(...sStart);
      await page.mouse.move(...sProbe);
      const snappedPreview = await page.evaluate(p => WaffleNavHost.snapAt(p), tc.probe);
      assert.ok(Math.abs(snappedPreview[0] - tc.expect[0]) < 1e-3 && Math.abs(snappedPreview[1] - tc.expect[1]) < 1e-3,
        tc.label + ": snapAt landed on " + snappedPreview.join(", "));
      await page.mouse.click(...sProbe);

      const state = () => page.evaluate(() => {
        const host = WaffleNavHost, doc = host.doc(), def = host.project().library.find(d => d.dynamic);
        return {
          wires: doc.items.filter(i => i.kind === "wire").map(w => w.points),
          pins: (def?.dynamic?.pins || []).map(p => [p.number, p.orientation])
        };
      });
      const after = await state();
      assert.equal(after.wires.length, 1, tc.label + ": clicking dynamic connector edge auto-commits wire");
      assert.ok(Math.abs(after.wires[0].at(-1)[0] - tc.expect[0]) < 1e-3 && Math.abs(after.wires[0].at(-1)[1] - tc.expect[1]) < 1e-3,
        tc.label + ": committed wire end matches snapped edge");
      assert.deepEqual(after.pins, [["1", tc.side]], tc.label + ": settle created pin 1 on " + tc.side);

      await page.evaluate(() => WaffleNavHost.act("undo"));
      const undone = await state();
      assert.deepEqual([undone.wires.length, undone.pins.length], [0, 0], tc.label + ": single Undo removes both wire and dynamic pin");

      await page.evaluate(() => WaffleNavHost.act("redo"));
      const redone = await state();
      assert.deepEqual([redone.wires.length, redone.pins], [1, [["1", tc.side]]], tc.label + ": Redo restores both wire and dynamic pin");
    }
    console.log("PASS dynamic connector edge snap, auto-commit, Undo and Redo across 1.0 mm, 0.5 mm rotated+mirrored, and snap OFF");
  } finally {await page.close();}
}

if (require.main === module)
  require("../support/standalone-chromium.cjs")({channel:"chrome"},finish,error=>{console.error(error);process.exitCode=1;});
module.exports = finish;
