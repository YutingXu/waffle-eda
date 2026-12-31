"use strict";
// Browser integration test for Polygon Slice, Combine and Subtract actions (Issue #239 Task 5):
//   - Tools › Polygon pours submenu items (no trailing "…")
//   - Context menu enablement (1 vs 2 selected pours, hidden on cutout)
//   - Interactive polygon-slice via T G S chord (clicks + Enter, Tab gap width) + single-step Undo
//   - polygon-combine via T G C / context menu + repour + single-step Undo
//   - polygon-subtract: 2-selected AND 1-selected interactive pickPoint + repour + single-step Undo
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const URL = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;

async function clickWorld(page, pt) {
  const [x, y] = await page.evaluate(p => {
    const h = WaffleNavHost, box = h.canvas().getBoundingClientRect(), s = h.view().worldToScreen(p);
    return [box.left + s[0], box.top + s[1]];
  }, pt);
  await page.mouse.click(x, y);
}

async function rightClickWorld(page, pt) {
  const [x, y] = await page.evaluate(p => {
    const h = WaffleNavHost, box = h.canvas().getBoundingClientRect(), s = h.view().worldToScreen(p);
    return [box.left + s[0], box.top + s[1]];
  }, pt);
  await page.mouse.click(x, y, {button: "right"});
}

module.exports = async function run(browser) {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  try {
    await page.addInitScript(() => {
      globalThis.ATRIUM_UNDO_VERIFY = "throw";
      if (!sessionStorage.getItem("poly-ops-test")) {
        sessionStorage.setItem("poly-ops-test", "1");
        localStorage.clear();
        localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.efficiency": "always", "general.startPage": "always"}}));
      }
    });
    await page.goto(URL);
    await page.waitForFunction(() => document.querySelector("dialog[open] [data-start-action=demo]") || globalThis.WaffleNavHost?.project?.()?.documents?.length > 1, null, {timeout: 30000});
    await page.waitForFunction(() => {
      if (globalThis.WaffleNavHost?.project?.()?.documents?.some(d => d.kind === "pcb") && !document.querySelector("dialog.sp-dialog[open]")) return true;
      const now = Date.now();
      if (!(globalThis.__demoAt > now - 1500)) { globalThis.__demoAt = now; document.querySelector("dialog[open] [data-start-action=demo]")?.click(); }
      return false;
    }, null, {timeout: 45000});

    // Helper: set up a clean test board with polygons and vias
    async function setupBoard(spec) {
      await page.evaluate(async cfg => {
        await WaffleLazy.need(["WafflePolygonPour", "WafflePCBDrawUI", "WafflePCBEdit", "WaffleRules", "WafflePourManager"]);
        const H = WaffleNavHost, PP = WafflePolygonPour;
        const d = H.project().documents.find(x => x.kind === "pcb");
        await H.selectDocument(d.id);
        H.edit(() => {
          d.grid = 1;
          d.outline = [[0, 0], [60, 0], [60, 40], [0, 40]];
          d.items = cfg.items.map(it => it.kind === "polygon" && !it.cutout ? PP.make(it.points, it) : it);
          PP.apply(d, H.defs(), {project: H.project()});
        });
        const v = H.view();
        v.restoreCamera({...v.camera(), cx: 30, cy: 20, scale: 12});
        H.select([]);
        H.redraw();
      }, spec);
    }

    const pourArea = (polyId) => page.evaluate(id => {
      const d = WaffleNavHost.doc();
      return WafflePourManager.area((d.pcbDrawing?.pours || []).filter(r => id == null || r.polygon === id));
    }, polyId);

    // 1. Verify Tools › Polygon pours menu items (labels & no trailing "…")
    const menuItems = await page.evaluate(() =>
      [...document.querySelectorAll('#sub-tools-pours [role="menuitem"], #sub-tools-pours [role="menuitemcheckbox"]')].map(b => ({
        action: b.dataset.action,
        label: b.textContent.trim()
      }))
    );
    const byAction = Object.fromEntries(menuItems.map(m => [m.action, m.label]));
    assert.equal(byAction["polygon-slice"], "Slice polygon pour");
    assert.equal(byAction["polygon-combine"], "Combine selected polygons");
    assert.equal(byAction["polygon-subtract"], "Subtract polygons from selected");

    // 2. Context menu enablement: 1 pour vs 2 pours vs cutout
    await setupBoard({
      items: [
        {id: "v1", kind: "via", x: 10, y: 15, diameter: 1, drill: .5, layer: "Multi", net: "GND"},
        {id: "v2", kind: "via", x: 30, y: 15, diameter: 1, drill: .5, layer: "Multi", net: "GND"},
        {id: "p1", kind: "polygon", name: "GND_1", net: "GND", layer: "Top", pourIndex: 0, points: [[5, 5], [25, 5], [25, 25], [5, 25]]},
        {id: "p2", kind: "polygon", name: "GND_2", net: "GND", layer: "Top", pourIndex: 1, points: [[20, 5], [40, 5], [40, 25], [20, 25]]},
        {id: "cut1", kind: "polygon", cutout: true, layer: "Top", closed: true, width: 0, points: [[46, 10], [54, 10], [54, 20], [46, 20]]}
      ]
    });

    // Right-click 1 polygon pour -> Slice enabled, Combine disabled, Subtract enabled
    await page.evaluate(() => WaffleNavHost.select(["p1"], "p1"));
    await rightClickWorld(page, [5, 10]);
    const ctxMenu = page.locator(".nav-menu[role=menu]:not(.nav-submenu)");
    await ctxMenu.waitFor({state: "visible"});
    const singleStates = await page.evaluate(() => {
      const m = document.querySelector(".nav-menu[role=menu]:not(.nav-submenu)");
      const get = a => { const b = m.querySelector(`[data-menu-action="${a}"]`); return b ? {present: true, disabled: b.disabled} : {present: false}; };
      return {slice: get("polygon-slice"), combine: get("polygon-combine"), subtract: get("polygon-subtract")};
    });
    assert.deepEqual(singleStates, {
      slice: {present: true, disabled: false},
      combine: {present: true, disabled: true},
      subtract: {present: true, disabled: false}
    }, "context menu with 1 selected pour");
    await page.keyboard.press("Escape");
    await ctxMenu.waitFor({state: "hidden"});

    // Select 2 pours on same layer, right-click one -> Combine & Subtract both enabled
    await page.evaluate(() => WaffleNavHost.select(["p1", "p2"], "p1"));
    await rightClickWorld(page, [5, 10]);
    await ctxMenu.waitFor({state: "visible"});
    const multiStates = await page.evaluate(() => {
      const m = document.querySelector(".nav-menu[role=menu]:not(.nav-submenu)");
      const get = a => { const b = m.querySelector(`[data-menu-action="${a}"]`); return b ? {present: true, disabled: b.disabled} : {present: false}; };
      return {slice: get("polygon-slice"), combine: get("polygon-combine"), subtract: get("polygon-subtract")};
    });
    assert.deepEqual(multiStates, {
      slice: {present: true, disabled: false},
      combine: {present: true, disabled: false},
      subtract: {present: true, disabled: false}
    }, "context menu with 2 selected pours");

    // 3. Run Combine selected polygons from the open context menu -> merges p1 + p2 + single-step Undo
    const beforeCombine = await page.evaluate(() => JSON.stringify(WaffleNavHost.doc()));
    const histCombine = await page.evaluate(() => WaffleNavHost.undoSteps().history.length);
    await ctxMenu.locator('[data-menu-action="polygon-combine"]').click();
    await page.waitForFunction(n => WaffleNavHost.undoSteps().history.length === n + 1, histCombine);
    const afterCombine = await page.evaluate(() => {
      const d = WaffleNavHost.doc();
      return {
        pours: d.items.filter(i => i.kind === "polygon" && !i.cutout).map(i => i.id),
        sel: WaffleNavHost.selection()
      };
    });
    assert.deepEqual(afterCombine.pours, ["p1"], "combined into single polygon p1");
    assert.deepEqual(afterCombine.sel, ["p1"], "selection updated to combined polygon");
    const combinedCopper = await pourArea("p1");
    assert.ok(combinedCopper > 650 && combinedCopper < 750, `combined copper expected ~700 mm², got ${combinedCopper.toFixed(1)}`);

    // Single-step Undo restores exact pre-combine board
    await page.evaluate(() => WaffleNavHost.act("undo"));
    assert.equal(await page.evaluate(() => WaffleNavHost.undoSteps().history.length), histCombine);
    assert.equal(await page.evaluate(() => JSON.stringify(WaffleNavHost.doc())), beforeCombine, "Undo restores combine cleanly");

    // Right-click cutout edge -> header says "Polygon pour cutout" and Slice, Combine, Subtract all hidden!
    await page.evaluate(() => WaffleNavHost.select([]));
    await rightClickWorld(page, [46, 15]);
    await ctxMenu.waitFor({state: "visible"});
    const cutoutStates = await page.evaluate(() => {
      const m = document.querySelector(".nav-menu[role=menu]:not(.nav-submenu)");
      const head = m.querySelector(".nav-menu-head")?.textContent?.trim() || "";
      return {head, actions: ["polygon-slice", "polygon-combine", "polygon-subtract"].map(a => !!m.querySelector(`[data-menu-action="${a}"]`))};
    });
    assert.equal(cutoutStates.head, "Polygon pour cutout", "cutout context menu header distinguishes cutout from pour");
    assert.deepEqual(cutoutStates.actions, [false, false, false], "Slice/Combine/Subtract hidden on cutout");
    await page.keyboard.press("Escape");
    await ctxMenu.waitFor({state: "hidden"});

    // Right-clicking a pour while only via v1 is selected picks the pour:
    // Subtract must be enabled and Slice must seed sliceIds = [p2] rather than slicing all pours.
    const rightClickP2 = async () => {
      const at = await page.evaluate(() => {
        const H = WaffleNavHost, v = H.view(), box = H.canvas().getBoundingClientRect();
        H.select(["v1"], "v1");
        v.restoreCamera({...v.camera(), cx: 35, cy: 15}); H.redraw();
        const p2 = H.doc().items.find(i => i.id === "p2"), [a, b] = p2.points, p = v.worldToScreen([(a[0] + b[0]) / 2, (a[1] + b[1]) / 2]);
        return [box.left + p[0], box.top + p[1]];
      });
      await page.mouse.click(...at, {button: "right"});
    };
    await rightClickP2();
    await ctxMenu.waitFor({state: "visible"});
    const unselState = await page.evaluate(() => {
      const m = document.querySelector(".nav-menu[role=menu]:not(.nav-submenu)");
      const subBtn = m.querySelector('[data-menu-action="polygon-subtract"]');
      const slcBtn = m.querySelector('[data-menu-action="polygon-slice"]');
      return {subDisabled: subBtn?.disabled, slcDisabled: slcBtn?.disabled};
    });
    assert.deepEqual(unselState, {subDisabled: false, slcDisabled: false}, "Subtract & Slice enabled on a right-clicked pour even with a via selected");
    await ctxMenu.locator('[data-menu-action="polygon-slice"]').click();
    await page.waitForFunction(() => globalThis.WafflePCBDrawUI?.session?.id === "polygon-slice");
    const seededSliceIds = await page.evaluate(() => WafflePCBDrawUI.session.sliceIds);
    assert.deepEqual(seededSliceIds, ["p2"], "Slice from context menu seeds clicked pour when only a via is selected");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !globalThis.WafflePCBDrawUI?.session);

    // Subtract from context menu on unselected pour with via selected -> enters pick-point targeting p2!
    await rightClickP2();
    await ctxMenu.waitFor({state: "visible"});
    await ctxMenu.locator('[data-menu-action="polygon-subtract"]').click();
    await page.waitForFunction(() => WaffleNavHost.tool() === "pick-point");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => WaffleNavHost.tool() !== "pick-point");

    // 4. Interactive polygon-slice via T G S chord: clicks + Enter + repour + single-step Undo
    await setupBoard({
      items: [
        {id: "v1", kind: "via", x: 10, y: 20, diameter: 1, drill: .5, layer: "Multi", net: "GND"},
        {id: "v2", kind: "via", x: 40, y: 20, diameter: 1, drill: .5, layer: "Multi", net: "GND"},
        {id: "big", kind: "polygon", name: "GND_MAIN", net: "GND", layer: "Top", pourIndex: 0, points: [[5, 5], [45, 5], [45, 35], [5, 35]]}
      ]
    });
    const beforeSlice = await page.evaluate(() => JSON.stringify(WaffleNavHost.doc()));
    const histSlice = await page.evaluate(() => WaffleNavHost.undoSteps().history.length);
    await page.locator("#canvas").focus();
    await page.keyboard.press("t");
    await page.keyboard.press("g");
    await page.keyboard.press("s");
    await page.waitForFunction(() => globalThis.WafflePCBDrawUI?.session?.id === "polygon-slice");
    await clickWorld(page, [22, 2]);
    await clickWorld(page, [22, 38]);
    await page.keyboard.press("Enter");
    await page.waitForFunction(n => WaffleNavHost.undoSteps().history.length === n + 1, histSlice);
    await page.waitForFunction(() => !globalThis.WafflePCBDrawUI?.session);

    const sliceState = await page.evaluate(() => {
      const d = WaffleNavHost.doc();
      const ps = d.items.filter(i => i.kind === "polygon" && !i.cutout);
      return {count: ps.length, names: ps.map(p => p.name), sel: WaffleNavHost.selection()};
    });
    assert.equal(sliceState.count, 2, "polygon sliced into 2 pieces");
    assert.deepEqual(sliceState.names, ["GND_MAIN", "GND_MAIN_2"]);
    assert.equal(sliceState.sel.length, 2, "both resulting pieces selected");
    const slicedCopper = await pourArea(null);
    assert.ok(slicedCopper > 1100, `repoured sliced copper expected >1100 mm², got ${slicedCopper.toFixed(1)}`);

    // Single-step Undo restores unsliced polygon
    await page.evaluate(() => WaffleNavHost.act("undo"));
    assert.equal(await page.evaluate(() => WaffleNavHost.undoSteps().history.length), histSlice);
    assert.equal(await page.evaluate(() => JSON.stringify(WaffleNavHost.doc())), beforeSlice, "Undo restores slice cleanly");

    // 4b. Tab dialog during polygon-slice exposes Gap length field (default 0 mm) and applies non-zero gap
    await page.locator("#canvas").focus();
    await page.keyboard.press("t");
    await page.keyboard.press("g");
    await page.keyboard.press("s");
    await page.waitForFunction(() => globalThis.WafflePCBDrawUI?.session?.id === "polygon-slice");
    await page.keyboard.press("Tab");
    const propDlg = page.locator("dialog.pcbdraw-props[open]");
    await propDlg.waitFor({state: "visible"});
    const gapInput = propDlg.locator('input[aria-label^="Gap"]');
    await gapInput.waitFor({state: "visible"});
    assert.equal(await gapInput.inputValue(), "0", "default slice gap is 0");
    await gapInput.fill("2");
    await gapInput.dispatchEvent("change");
    await propDlg.getByRole("button", {name: "Resume"}).click();
    await propDlg.waitFor({state: "hidden"});
    assert.equal(await page.evaluate(() => WafflePCBDrawUI.prefs.slice.gap), 2, "Tab dialog updated prefs.slice.gap");
    await clickWorld(page, [25, 2]);
    await clickWorld(page, [25, 38]);
    await page.keyboard.press("Enter");
    await page.waitForFunction(n => WaffleNavHost.undoSteps().history.length === n + 1, histSlice);
    const gapCopper = await pourArea(null);
    assert.ok(slicedCopper - gapCopper > 40, `2 mm slice gap removed copper band (0-gap=${slicedCopper.toFixed(1)}, 2mm-gap=${gapCopper.toFixed(1)})`);
    await page.evaluate(() => { WafflePCBDrawUI.prefs.slice.gap = 0; WaffleNavHost.act("undo"); });
    assert.equal(await page.evaluate(() => JSON.stringify(WaffleNavHost.doc())), beforeSlice, "Undo restores gapped slice cleanly");

    // 5. Subtract Polygons: 2-selected (different nets) + single-step Undo
    await setupBoard({
      items: [
        {id: "v1", kind: "via", x: 10, y: 20, diameter: 1, drill: .5, layer: "Multi", net: "GND"},
        {id: "v2", kind: "via", x: 35, y: 20, diameter: 1, drill: .5, layer: "Multi", net: "+3V3"},
        {id: "gnd", kind: "polygon", name: "GND", net: "GND", layer: "Top", pourIndex: 0, points: [[5, 5], [35, 5], [35, 35], [5, 35]]},
        {id: "pwr", kind: "polygon", name: "3V3", net: "+3V3", layer: "Top", pourIndex: 1, points: [[25, 10], [45, 10], [45, 30], [25, 30]]}
      ]
    });
    const beforeSub2 = await page.evaluate(() => JSON.stringify(WaffleNavHost.doc()));
    const histSub2 = await page.evaluate(() => WaffleNavHost.undoSteps().history.length);
    const areaGndBefore = await pourArea("gnd");
    await page.evaluate(() => WaffleNavHost.select(["gnd", "pwr"], "gnd"));
    await page.locator("#canvas").focus();
    await page.keyboard.press("t");
    await page.keyboard.press("g");
    await page.keyboard.press("u");
    await page.waitForFunction(n => WaffleNavHost.undoSteps().history.length === n + 1, histSub2);
    const areaGndAfter = await pourArea("gnd");
    assert.ok(areaGndBefore - areaGndAfter > 150, `GND copper reduced by ~200 mm², delta=${(areaGndBefore - areaGndAfter).toFixed(1)}`);
    assert.equal(await page.evaluate(() => !!WaffleNavHost.doc().items.find(i => i.id === "pwr")), true, "cutter preserved");
    await page.evaluate(() => WaffleNavHost.act("undo"));
    assert.equal(await page.evaluate(() => JSON.stringify(WaffleNavHost.doc())), beforeSub2, "Undo restores 2-selected subtract");

    // 6. Subtract Polygons: 1-selected -> interactive pickPoint to click cutter polygon + single-step Undo
    const histSub1 = await page.evaluate(() => WaffleNavHost.undoSteps().history.length);
    await page.evaluate(() => WaffleNavHost.select(["gnd"], "gnd"));
    await page.evaluate(() => WaffleNavHost.act("polygon-subtract"));
    await page.waitForFunction(() => WaffleNavHost.tool() === "pick-point");
    await clickWorld(page, [40, 20]); // inside pwr cutter
    await page.waitForFunction(n => WaffleNavHost.undoSteps().history.length === n + 1, histSub1);
    const areaGndAfterPick = await pourArea("gnd");
    assert.ok(areaGndBefore - areaGndAfterPick > 150, `pickPoint subtract reduced GND copper, delta=${(areaGndBefore - areaGndAfterPick).toFixed(1)}`);
    await page.evaluate(() => WaffleNavHost.act("undo"));
    assert.equal(await page.evaluate(() => JSON.stringify(WaffleNavHost.doc())), beforeSub2, "Undo restores pickPoint subtract");

    assert.deepEqual(errors, []);
    console.log("PASS browser-polygon-actions: menu, context menu, T G S slice, combine, subtract (2-sel & pickPoint), Undo");
  } finally {
    await page.close();
  }
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"},
    browser => module.exports(browser),
    error => { console.error(error); process.exitCode = 1; }
  );
}
