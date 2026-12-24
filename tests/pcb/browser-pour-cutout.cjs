"use strict";
// Polygon pour cutout browser integration test:
//   - PCB Active Bar Polygon flyout (Polygon Pour + Polygon pour cutout + Solid region + Fill + Keepout region + Keepout track)
//   - Place › Polygon pour cutout and P Y shortcut placement over Top and Bottom copper pours
//   - Immediate copper void creation and single-step Undo
//   - Inspector Name & Layer (Top <-> Multi) with atomic repour of affected layers
//   - Double-click guard (does not open copper Pour Properties dialog)
//   - Context menu guard (hides Repour this pour, Pour properties…, and Net items)
//   - Pour Manager panel (offers Multi / All copper layers, omits Properties…)
//   - What the editor says where a copper rule cannot be applied: placing, moving to another layer, the pour dialog,
//     Repour in the Pours panel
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

async function dblClickWorld(page, pt) {
  const [x, y] = await page.evaluate(p => {
    const h = WaffleNavHost, box = h.canvas().getBoundingClientRect(), s = h.view().worldToScreen(p);
    return [box.left + s[0], box.top + s[1]];
  }, pt);
  await page.mouse.dblclick(x, y);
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
      if (!sessionStorage.getItem("cutout-test")) {
        sessionStorage.setItem("cutout-test", "1");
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

    // Build a clean 2-layer board with poured Top and Bottom GND polygons.
    await page.evaluate(async () => {
      await WaffleLazy.need(["WafflePolygonPour", "WafflePCBDrawUI", "WafflePourManager"]);
      const H = WaffleNavHost, A = Waffle, PP = WafflePolygonPour;
      const d = H.project().documents.find(x => x.kind === "pcb");
      await H.selectDocument(d.id);
      d.grid = 1;
      d.outline = [[0, 0], [50, 0], [50, 40], [0, 40]];
      const via = {id: "v-gnd", kind: "via", x: 6, y: 6, diameter: 1, drill: .5, layer: "Multi", net: "GND"};
      const topPour = PP.make([[2, 2], [48, 2], [48, 38], [2, 38]], {id: "pour-top", name: "GND Top", net: "GND", layer: "Top", pourIndex: 0});
      const botPour = PP.make([[2, 2], [48, 2], [48, 38], [2, 38]], {id: "pour-bot", name: "GND Bot", net: "GND", layer: "Bottom", pourIndex: 1});
      H.edit(() => {
        d.items = [via, topPour, botPour];
        PP.apply(d, H.defs(), {project: H.project()});
      });
      const v = H.view();
      v.restoreCamera({...v.camera(), cx: 25, cy: 20, scale: 12});
      H.select([]);
      H.redraw();
    });

    const pourArea = (polyId) => page.evaluate(id => {
      const d = WaffleNavHost.doc();
      return WafflePourManager.area((d.pcbDrawing?.pours || []).filter(r => r.polygon === id));
    }, polyId);

    const baseTopArea = await pourArea("pour-top");
    const baseBotArea = await pourArea("pour-bot");
    assert.ok(baseTopArea > 1500 && baseBotArea > 1500, `expected poured Top (${baseTopArea}) and Bottom (${baseBotArea})`);

    // 1. PCB Active Bar Polygon sticky-flyout dropdown contains Polygon Pour & Polygon pour cutout.
    const polyBtn = page.locator('#tools button.tool[data-tool-group="polygon"]');
    await polyBtn.waitFor({state: "visible"});
    await polyBtn.click({button: "right"});
    const flyout = page.locator("#active-bar-flyout");
    await flyout.waitFor({state: "visible"});
    const flyoutLabels = await flyout.locator('[role="menuitem"] > span:first-child').allTextContents();
    assert.deepEqual(flyoutLabels, ["Polygon pour", "Polygon pour cutout", "Solid region", "Fill", "Keepout region", "Keepout track", "Board cutout (polygon)", "Board cutout (rectangle)"]);
    await flyout.getByRole("menuitem", {name: "Polygon pour cutout"}).click();
    await page.waitForFunction(() => globalThis.WafflePCBDrawUI?.session?.id === "pcb-pour-cutout");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !globalThis.WafflePCBDrawUI?.session);

    // 2. Place menu contains Polygon pour cutout right after Polygon Pour.
    const placeLabels = await page.evaluate(() =>
      [...document.querySelectorAll('.work-menu[data-menu="place"] [data-scope="pcb"][role="menuitem"]')].map(b => b.dataset.action)
    );
    assert.equal(placeLabels.indexOf("pcb-pour-cutout"), placeLabels.indexOf("polygon-pour") + 1);

    // 3. Activate via P Y shortcut and draw a 10x10 cutout over the poured copper.
    const beforeState = await page.evaluate(() => JSON.stringify(WaffleNavHost.doc()));
    const historyBefore = await page.evaluate(() => WaffleNavHost.undoSteps().history.length);
    await page.locator("#canvas").focus();
    await page.keyboard.press("p");
    await page.keyboard.press("y");
    await page.waitForFunction(() => globalThis.WafflePCBDrawUI?.session?.id === "pcb-pour-cutout");
    await clickWorld(page, [20, 15]);
    await clickWorld(page, [30, 15]);
    await clickWorld(page, [30, 25]);
    await clickWorld(page, [20, 25]);
    await page.keyboard.press("Enter");
    await page.waitForFunction(n => WaffleNavHost.undoSteps().history.length === n + 1, historyBefore);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !globalThis.WafflePCBDrawUI?.session);

    const cutoutId = await page.evaluate(() => {
      const it = WaffleNavHost.doc().items.find(i => i.kind === "polygon" && i.cutout);
      return it ? it.id : null;
    });
    assert.ok(cutoutId, "cutout item created");

    // Top pour lost ~100 mm² void; Bottom pour untouched.
    const topAfterCut = await pourArea("pour-top");
    const botAfterCut = await pourArea("pour-bot");
    assert.ok(baseTopArea - topAfterCut > 90 && baseTopArea - topAfterCut < 115, `Top void expected ~100 mm², got ${(baseTopArea - topAfterCut).toFixed(2)}`);
    assert.ok(Math.abs(baseBotArea - botAfterCut) < 1, `Bottom pour should be untouched, delta=${Math.abs(baseBotArea - botAfterCut)}`);

    // 4. Select the cutout and inspect it: Name + Layer (Top <-> Multi), no pour-properties hint.
    await page.evaluate(id => { WaffleNavHost.select([id], id); }, cutoutId);
    await page.waitForFunction(() => document.querySelector('#inspector select[aria-label="Layer"]'));
    const inspectorInfo = await page.evaluate(() => {
      const name = document.querySelector('#inspector input[aria-label="Name"]');
      const layer = document.querySelector('#inspector select[aria-label="Layer"]');
      const hint = document.querySelector("#inspector .pcbdraw-hint")?.textContent || "";
      const options = layer ? [...layer.options].map(o => [o.value, o.textContent]) : [];
      return {hasName: !!name, layerVal: layer?.value, options, hint};
    });
    assert.equal(inspectorInfo.hasName, true);
    assert.equal(inspectorInfo.layerVal, "Top");
    assert.ok(inspectorInfo.options.some(([v, t]) => v === "Multi" && /All copper layers/i.test(t)));
    assert.ok(!/Double-click for pour properties/i.test(inspectorInfo.hint));

    // Switch Layer to Multi -> repours BOTH Top and Bottom atomically.
    const histBeforeLayer = await page.evaluate(() => WaffleNavHost.undoSteps().history.length);
    await page.evaluate(() => {
      const sel = document.querySelector('#inspector select[aria-label="Layer"]');
      sel.value = "Multi";
      sel.dispatchEvent(new Event("change", {bubbles: true}));
    });
    await page.waitForFunction(n => WaffleNavHost.undoSteps().history.length === n + 1, histBeforeLayer);
    const botAfterMulti = await pourArea("pour-bot");
    assert.ok(baseBotArea - botAfterMulti > 90 && baseBotArea - botAfterMulti < 115, `Bottom void expected ~100 mm² on Multi, got ${(baseBotArea - botAfterMulti).toFixed(2)}`);

    // Switch Layer back to Top -> Bottom copper restores!
    const histBeforeTop = await page.evaluate(() => WaffleNavHost.undoSteps().history.length);
    await page.evaluate(() => {
      const sel = document.querySelector('#inspector select[aria-label="Layer"]');
      sel.value = "Top";
      sel.dispatchEvent(new Event("change", {bubbles: true}));
    });
    await page.waitForFunction(n => WaffleNavHost.undoSteps().history.length === n + 1, histBeforeTop);
    const botRestored = await pourArea("pour-bot");
    assert.ok(Math.abs(baseBotArea - botRestored) < 1, `Bottom pour should restore when switching Multi -> Top`);

    // 5. Double-click guard: double-clicking the cutout edge does NOT open Pour Properties dialog.
    await dblClickWorld(page, [20, 20]);
    await page.waitForTimeout(150);
    const pourDialogOpen = await page.evaluate(() => !!document.querySelector("dialog[open]"));
    assert.equal(pourDialogOpen, false, "double-clicking a cutout must not open Pour Properties");

    // 6. Context menu guard: right-clicking the cutout edge hides Repour this pour, Pour properties…, and Net items.
    await rightClickWorld(page, [20, 20]);
    const ctxMenu = page.locator(".nav-menu[role=menu]");
    await ctxMenu.waitFor({state: "visible"});
    const ctxLabels = await ctxMenu.locator('[role="menuitem"]').allTextContents();
    assert.ok(ctxLabels.some(t => /Edit outline/.test(t)), "Edit outline kept on cutout");
    assert.ok(!ctxLabels.some(t => /Pour Properties/.test(t)), "Pour Properties hidden on cutout");
    assert.ok(!ctxLabels.some(t => /Repour this pour|Repour GND/.test(t)), "Repour this pour hidden on cutout");
    assert.ok(!ctxLabels.some(t => /Select net|Highlight net|Net properties/.test(t)), "Net items hidden on cutout");
    await page.keyboard.press("Escape");

    // 7. Pour Manager panel: offers Multi in layer select and omits Properties… button on cutouts.
    await page.evaluate(id => {
      WaffleNavHost.act("pour-manager");
      WaffleNavHost.select([id], id);
    }, cutoutId);
    await page.waitForFunction(() => document.querySelector('.panel-pours .pm-detail select[data-key="layer"]'));
    const pmInfo = await page.evaluate(() => {
      const detail = document.querySelector(".panel-pours .pm-detail");
      const layer = detail.querySelector('select[data-key="layer"]');
      const opts = [...layer.options].map(o => o.value);
      const buttons = [...detail.querySelectorAll("button")].map(b => b.textContent.trim());
      return {opts, buttons};
    });
    assert.ok(pmInfo.opts.includes("Multi"), "Pour Manager offers Multi for cutouts");
    assert.ok(!pmInfo.buttons.some(b => /Properties/.test(b)), "Pour Manager omits Properties… on cutouts");
    // Verify unnamed Multi cutout row text displays "Cutout on All copper layers" and "Cutout · All copper layers".
    await page.evaluate(() => {
      const sel = document.querySelector('.panel-pours .pm-detail select[data-key="layer"]');
      sel.value = "Multi";
      sel.dispatchEvent(new Event("change", {bubbles: true}));
    });
    await page.waitForFunction(id => {
      const row = document.querySelector(`.panel-pours .pm-row[data-id="${id}"]`);
      return row?.querySelector(".pm-name")?.textContent?.trim() === "Cutout on All copper layers";
    }, cutoutId);
    const pmMultiText = await page.evaluate(id => {
      const row = document.querySelector(`.panel-pours .pm-row[data-id="${id}"]`);
      return {
        name: row?.querySelector(".pm-name")?.textContent?.trim(),
        meta: row?.querySelector(".pm-meta")?.textContent?.trim()
      };
    }, cutoutId);
    assert.equal(pmMultiText.name, "Cutout on All copper layers", "Pour Manager names unnamed Multi cutout cleanly");
    assert.equal(pmMultiText.meta, "Cutout · All copper layers", "Pour Manager meta shows Cutout · All copper layers");
    // Undo the extra Multi change in Pour Manager before the final 3-step Undo check.
    await page.evaluate(() => WaffleNavHost.act("undo"));

    // 8. Undo back to before placement: 2 layer changes + 1 cutout placement = 3 single-step undos restore exact state.
    await page.evaluate(() => {
      WaffleNavHost.act("undo");
      WaffleNavHost.act("undo");
      WaffleNavHost.act("undo");
    });
    assert.equal(await page.evaluate(() => WaffleNavHost.undoSteps().history.length), historyBefore);
    assert.equal(await page.evaluate(() => JSON.stringify(WaffleNavHost.doc())), beforeState, "single-step Undo restores board and poured copper");

    // 9. A copper rule measured from a part whose name two parts have cannot be applied: every command that pours
    // within its edit says which pour kept its copper and why, and none says it repoured.
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleRules", "WaffleDFA", "WaffleDesignQuery", "WafflePolygonPourUI"]);
      const H = WaffleNavHost, d = H.doc(), info = H.info, set = WaffleRules.stored(d, H.project()) || WaffleRules.create();
      WafflePolygonPour.live.setMode("manual");
      globalThis.__said = []; H.info = (m, ...more) => { __said.push(m); return info.call(H, m, ...more); };
      const part = (id, x) => ({id, kind: "part", def: H.project().library.find(l => l.footprint?.pads?.length).id, ref: "U77", x, y: 33, angle: 0, layer: "Top", pinNets: {}});
      const wide = {...WaffleRules.create().list.find(r => r.type === "clearance"), id: "wide", name: "Wide gap", enabled: true, priority: 1, gap: .9,
        scope: {languageVersion: 1, source: "object near U77 within 3 mm"}, scope2: {languageVersion: 1, source: "object"}};
      H.edit(() => { d.items.push(part("p1", 12), part("p2", 36)); WaffleRules.store(d, H.project(), {...set, list: [wide, ...(set.list || [])]}); });
      WafflePCBDrawUI.start?.("pcb-pour-cutout") ?? H.act("pcb-pour-cutout");
    });
    const said = () => page.evaluate(() => __said.splice(0).join(" | "));
    const stopped = async what => {
      await page.waitForFunction(() => __said.some(m => /Wide gap/.test(m)), null, {timeout: 20000}).catch(() => {});
      const text = await said();
      assert.match(text, /kept (its|their) previous copper and stays? stale: a design rule could not be applied \(Wide gap/, what + ": " + text);
      assert.doesNotMatch(text, /repoured \d|poured ·/i, what);
      return text;
    };
    await page.waitForFunction(() => globalThis.WafflePCBDrawUI?.session?.id === "pcb-pour-cutout");
    await said();
    for (const p of [[20, 15], [30, 15], [30, 25], [20, 25]]) await clickWorld(page, p);
    await page.keyboard.press("Enter");
    assert.match(await stopped("a cutout placed"), /Polygon pour cutout placed on Top/);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !globalThis.WafflePCBDrawUI?.session);
    // The Pours panel took the inspector's place.
    if (!await page.locator("#inspector").isVisible()) await page.evaluate(() => WaffleDock.reveal("properties"));
    await page.locator("#inspector").waitFor();
    await page.evaluate(() => { const H = WaffleNavHost, id = H.doc().items.find(i => i.cutout).id; H.select([id], id); });
    await page.locator('#inspector select[aria-label="Layer"]').waitFor();
    await said();
    await page.evaluate(() => { const sel = document.querySelector('#inspector select[aria-label="Layer"]'); sel.value = "Multi"; sel.dispatchEvent(new Event("change", {bubbles: true})); });
    assert.match(await stopped("a cutout moved to another layer"), /Cutout moved to All copper layers/);
    await page.evaluate(() => {
      const H = WaffleNavHost;
      WafflePolygonPourUI.open({doc: H.doc(), defs: H.defs(), project: H.project(), unit: "mm", edit: H.edit.bind(H), info: m => H.info(m), options: {project: H.project()}, polygon: H.doc().items.find(i => i.id === "pour-top")});
    });
    await page.locator(".polygon-pour-dialog button", {hasText: /^Pour$/}).click();
    await stopped("the pour dialog");
    await page.evaluate(() => WaffleDock.reveal("pours"));
    await page.locator(".panel-pours button", {hasText: "Repour all"}).click();
    await page.waitForFunction(() => /^2 pours \(GND Top, GND Bot\) kept their previous copper and stay stale: a design rule could not be applied \(Wide gap/.test(document.querySelector(".panel-pours .pm-status").textContent));
    // A stopped pour's row says it kept its copper only where it has some: a pour shelved and restored has none.
    await page.evaluate(() => { const H = WaffleNavHost, id = H.doc().items.find(i => i.name === "GND Bot").id; H.select([id], id); });
    const row = name => page.locator(".panel-pours .pm-row", {hasText: name}).locator(".pm-why").textContent({timeout: 20000});
    assert.match(await row("GND Bot"), /^Kept its previous copper: a design rule could not be applied \(Wide gap/);
    for (const name of ["Shelve", "Restore"]) await page.locator(".panel-pours .pm-actions").getByRole("button", {name, exact: true}).click();
    await page.waitForFunction(() => /^The GND Bot pour has no copper: a design rule could not be applied \(Wide gap/.test(document.querySelector(".panel-pours .pm-status").textContent));
    assert.match(await row("GND Bot"), /^No copper: a design rule could not be applied \(Wide gap/);
    assert.match(await row("GND Top"), /^Kept its previous copper: a design rule could not be applied \(Wide gap/);
    assert.deepEqual(errors, []);
    console.log("PASS browser-pour-cutout: Active Bar flyout, P Y placement, copper void, Multi switch, guards, Pour Manager, Undo, what a stopped pour says");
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
