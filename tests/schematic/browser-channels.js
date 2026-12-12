"use strict";
// End-to-end Chromium browser test for Channeled Schematics (app/packages/schematic-authoring/channels.js):
// 1. Triggering Repeat as Channels with no selection enters Region Picker mode; dragging
//    over the circuit selects it and opens the floating .ui-popover card.
// 2. Controls (Count stepper/presets, Layout segmented Row/Col/Grid, Net scope chips,
//    Wrap frames switch) update the live preview.
// 3. Clicking "Explode 4 Channels" runs the WaffleMotion exploding animation, commits
//    all 4 channels + frames on the sheet in one undo step, and passes model validation.
// 4. Single Undo reverts the entire explosion cleanly.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const {chromium} = require("../support/playwright.cjs");

async function browserChannels(browser) {
  let ownBrowser = false;
  if (!browser) {
    const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const executablePath = process.env.CHROME || (fs.existsSync(macChrome) ? macChrome : undefined);
    browser = await chromium.launch({headless: true, ...(executablePath ? {executablePath} : {})});
    ownBrowser = true;
  }
  const page = await browser.newPage({viewport: {width: 1400, height: 900}});
  try {
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));

    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    // Dismiss start page if shown and ensure we are on the built-in example schematic
    await page.waitForFunction(() => !!globalThis.WaffleNavHost?.doc?.());
    const startDialog = page.locator("dialog.sp-dialog[open]");
    if (await startDialog.count()) {
      const sampleBtn = startDialog.locator('[data-start-action="demo"]').first();
      if (await sampleBtn.count()) {
        await sampleBtn.click();
        await page.locator("#doc-name").filter({hasText: "Sensor board"}).waitFor();
      } else {
        await page.keyboard.press("Escape");
      }
    }

    await page.evaluate(() => {
      const H = WaffleNavHost, p = H.project(), sch = p.documents.find(d => d.kind === "schematic");
      if (H.doc().id !== sch.id) H.selectDocument(sch.id);
      H.act("fit");
    });
    await page.waitForFunction(() => WaffleNavHost.doc().kind === "schematic" && !globalThis.WaffleMotion?.active());

    const origCount = await page.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "part").length);
    assert.ok(origCount >= 3, "example schematic has parts");

    // 1. Trigger with empty selection -> enters Region Picker mode
    await page.evaluate(() => {
      WaffleNavHost.select([]);
      WaffleNavHost.act("sch-repeat-channels");
    });
    await page.waitForFunction(() => !!globalThis.WaffleSchChannels?.active?.());

    // Drag across the entire schematic bounds on the canvas
    const dragCoords = await page.evaluate(() => {
      const H = WaffleNavHost, d = H.doc(), b = Waffle.docBounds(d, H.defs());
      const r = H.canvas().getBoundingClientRect();
      const s0 = H.view().worldToScreen([b[0] - 8, b[1] - 8]);
      const s1 = H.view().worldToScreen([b[2] + 8, b[3] + 8]);
      return {x0: r.left + s0[0], y0: r.top + s0[1], x1: r.left + s1[0], y1: r.top + s1[1]};
    });
    await page.mouse.move(dragCoords.x0, dragCoords.y0);
    await page.mouse.down();
    await page.mouse.move((dragCoords.x0 + dragCoords.x1) / 2, (dragCoords.y0 + dragCoords.y1) / 2);
    await page.mouse.move(dragCoords.x1, dragCoords.y1);
    await page.mouse.up();

    // Floating .ui-popover card opens
    const card = page.locator(".sch-channels-card");
    await card.waitFor({state: "visible"});
    assert.equal(await card.locator(".sch-channels-title").textContent(), "Repeat as Channels");

    // 2. Test interactive controls: switch to Grid layout, toggle a net chip, switch back to 4 channels
    await card.locator('.ui-segment:has-text("Grid")').click();
    assert.equal(await card.locator('.ui-segment:has-text("Grid")').getAttribute("aria-pressed"), "true");

    const vinChip = card.locator('.ui-chips .ui-chip').first();
    if (await vinChip.count()) {
      const before = await vinChip.getAttribute("aria-pressed");
      await vinChip.click();
      assert.notEqual(await vinChip.getAttribute("aria-pressed"), before, "net chip toggled");
      await vinChip.click();
      assert.equal(await vinChip.getAttribute("aria-pressed"), before, "net chip restored");
    }

    // Ensure count is 4 via preset chip
    await card.locator('.sch-channels-presets .ui-chip:has-text("4")').click();
    const goBtn = card.locator('button[data-variant="primary"]');
    assert.equal(await goBtn.textContent(), "Explode 4 Channels");

    // 3. Click Explode 4 Channels -> triggers exploding animation and commits
    await goBtn.click();
    await card.waitFor({state: "hidden"}).catch(() => {});

    // Wait for explosion animation to finish cleanly
    await page.waitForFunction(() => !globalThis.WaffleSchChannels?.exploding?.(), {timeout: 4000});

    const afterState = await page.evaluate(() => {
      const p = WaffleNavHost.project(), d = WaffleNavHost.doc();
      Waffle.validate(p);
      return {
        parts: d.items.filter(i => i.kind === "part").map(i => i.ref),
        frames: d.items.filter(i => WaffleSchObjects.isFrame(i)).map(i => i.text)
      };
    });

    assert.equal(afterState.parts.length, origCount * 4, "4x parts committed");
    assert.deepEqual(afterState.frames, ["CH1", "CH2", "CH3", "CH4"], "CH1..CH4 frames created");
    for (const k of [1, 2, 3, 4]) assert.ok(afterState.parts.includes("R1_CH" + k), "has R1_CH" + k);

    // 4. Create an override on CH2, open Channel Group popover, verify .ui-list/.ui-row overrides, and toggle 45° collapse/expand
    const ch2HitWorld = await page.evaluate(() => {
      const H = WaffleNavHost, d = H.doc();
      const g = d.channelGroups[0];
      const r1Ch2 = d.items.find(i => i.ref === "R1_CH2");
      WaffleSchChannels.prepareSettle(d);
      H.edit(() => { r1Ch2.value = "47k"; }, "Override R1_CH2");
      WaffleSchChannels.openGroupPopover(g.id, g.channels[0].id);
      return {x: r1Ch2.x, y: r1Ch2.y, id: r1Ch2.id};
    });

    const groupCard = page.locator(".sch-channel-group-card");
    await groupCard.waitFor({state: "visible"});
    assert.ok(await groupCard.locator(".ui-list .ui-row").count() >= 1, "override diff uses standard .ui-list .ui-row");

    // Click Stacked in Display segmented control -> collapses CH2..CH4 into 45° stack
    await groupCard.locator('.ui-segment:has-text("Stacked")').click();
    await page.waitForFunction(() => !globalThis.WaffleSchChannels?.exploding?.(), {timeout: 4000});

    const stackedCheck = await page.evaluate(pt => {
      const H = WaffleNavHost, d = H.doc(), pane = H.panes().find(p => p.docId === d.id);
      const hit = H.hitAt([pt.x, pt.y]);
      const hidden = WaffleSchChannels.hiddenIds(d);
      const projHidden = (globalThis.WaffleChecksCross?.projected?.(H, d) || []).filter(b => b._partId && hidden.has(b._partId)).length;
      const box = pane?.canvas.getBoundingClientRect();
      const sPt = pane && box ? [box.left + (pt.x - pane.vx) * pane.scale, box.top + (pt.y - pane.vy) * pane.scale] : null;
      const hiddenMarker = sPt ? globalThis.WaffleSchMarkers?.markerAt?.(pane, sPt[0], sPt[1]) : null;
      return {
        collapsed: !!d.channelGroups[0].collapsed,
        hiddenCount: hidden?.size || 0,
        hitId: hit?.id || null,
        projHidden,
        hiddenMarker: !!hiddenMarker
      };
    }, ch2HitWorld);
    assert.equal(stackedCheck.collapsed, true, "group marked collapsed");
    assert.ok(stackedCheck.hiddenCount > 0, "secondary channel items hidden");
    assert.notEqual(stackedCheck.hitId, ch2HitWorld.id, "hidden CH2 item is not hit-tested when stacked");
    assert.equal(stackedCheck.projHidden, 0, "projected cross badges exclude hidden channel items when stacked");
    assert.equal(stackedCheck.hiddenMarker, false, "schematic ERC marker hit-testing skips hidden channel items");

    // Click Expanded -> unfolds channels back out
    await groupCard.locator('.ui-segment:has-text("Expanded")').click();
    await page.waitForFunction(() => !globalThis.WaffleSchChannels?.exploding?.(), {timeout: 4000});

    const expandedCheck = await page.evaluate(pt => {
      const H = WaffleNavHost, d = H.doc();
      const hit = H.hitAt([pt.x, pt.y]);
      return {
        collapsed: !!d.channelGroups[0].collapsed,
        hiddenCount: WaffleSchChannels.hiddenItems(d)?.size || 0,
        hitId: hit?.id || null
      };
    }, ch2HitWorld);
    assert.equal(expandedCheck.collapsed, false, "group expanded again");
    assert.equal(expandedCheck.hiddenCount, 0, "no hidden items when expanded");
    assert.equal(expandedCheck.hitId, ch2HitWorld.id, "CH2 item is hit-tested again after expanding");

    // Close popover & undo override -> collapse -> expand -> commit (4 undo steps total)
    await page.keyboard.press("Escape");
    await page.evaluate(() => {
      WaffleNavHost.act("undo"); // expand
      WaffleNavHost.act("undo"); // collapse
      WaffleNavHost.act("undo"); // override
      WaffleNavHost.act("undo"); // repeat 4 channels
    });
    const undone = await page.evaluate(() => ({
      parts: WaffleNavHost.doc().items.filter(i => i.kind === "part").length,
      frames: WaffleNavHost.doc().items.filter(i => WaffleSchObjects.isFrame(i)).length
    }));
    assert.equal(undone.parts, origCount, "undo chain restored original part count");
    assert.equal(undone.frames, 0, "undo chain removed generated frames");

    assert.deepEqual(errors, [], "no page errors: " + errors.join("; "));
    console.log("Channeled schematics browser test passed.");
  } finally {
    await page.close();
    if (ownBrowser) await browser.close();
  }
}

module.exports = browserChannels;

if (require.main === module) {
  browserChannels().catch(err => {
    console.error(err);
    process.exit(1);
  });
}
