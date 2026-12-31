"use strict";
// End-to-end Chromium verification of WaffleAdaptive, WaffleAdaptiveSensors, real canvas drag pause
// measurement, Preferences search, Preferences › Adaptive controls (Clear timing / Clear all dialog),
// privacy boundaries, Reset All cleanup, and the zero-idle-CPU / zero-idle-timer invariant.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const APP = pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href;

async function openDemoBoard(page) {
  const welcome = page.locator("dialog.sp-dialog[open]");
  if (await welcome.count()) {
    await welcome.locator("[data-start-action=demo]").click();
    await welcome.waitFor({state: "hidden"});
  } else {
    await page.evaluate(() => WafflePrefs.openStartPage());
    await welcome.waitFor({state: "visible"});
    await welcome.locator("[data-start-action=demo]").click();
    await welcome.waitFor({state: "hidden"});
  }
  await page.waitForFunction(
    () => globalThis.WaffleNavHost?.project()?.documents?.some(d => d.kind === "pcb"),
    {timeout: 15000}
  );
  await page.evaluate(() => {
    const pcb = WaffleNavHost.project().documents.find(d => d.kind === "pcb");
    if (WaffleNavHost.doc()?.id !== pcb.id) WaffleNavHost.selectDocument(pcb.id);
    WaffleNavHost.setTool("select");
    WaffleNavHost.select([]);
  });
  await page.waitForFunction(() => WaffleNavHost.doc()?.kind === "pcb", {timeout: 15000});
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
}

async function findDraggablePartPoint(page) {
  return page.evaluate(() => {
    const h = WaffleNavHost;
    const c = h.canvas();
    const v = h.view();
    const r = c.getBoundingClientRect();
    const doc = h.doc();
    const defs = h.defs();
    const client = w => {
      const s = v.worldToScreen(w);
      return [r.left + s[0], r.top + s[1]];
    };
    const inside = ([x, y]) =>
      x > r.left + 40 && y > r.top + 40 && x < r.right - 80 && y < r.bottom - 80;
    const hitItem = ([x, y]) => h.hit(c, x, y)?.item || null;

    for (const item of doc.items) {
      if (item.kind !== "part" || item.locked) continue;
      const center = client([item.x, item.y]);
      if (inside(center) && hitItem(center)?.id === item.id) {
        return {id: item.id, x: Math.round(center[0]), y: Math.round(center[1])};
      }
      const box = globalThis.WaffleNavCommon?.itemBox?.(doc, defs, item);
      if (!box) continue;
      const a = client([box[0], box[1]]);
      const b = client([box[2], box[3]]);
      const x0 = Math.ceil(Math.min(a[0], b[0]));
      const x1 = Math.floor(Math.max(a[0], b[0]));
      const y0 = Math.ceil(Math.min(a[1], b[1]));
      const y1 = Math.floor(Math.max(a[1], b[1]));
      for (let y = y0; y <= y1; y += 3) {
        for (let x = x0; x <= x1; x += 3) {
          if (inside([x, y]) && hitItem([x, y])?.id === item.id) {
            return {id: item.id, x, y};
          }
        }
      }
    }
    return null;
  });
}

module.exports = async function adaptiveBrowser(browser) {
  const context = await browser.newContext({viewport: {width: 1280, height: 800}});
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  try {
    await page.goto(APP);
    await page.waitForFunction(
      () => globalThis.WaffleAdaptive && globalThis.WaffleAdaptiveSensors && globalThis.WafflePrefs,
      {timeout: 15000}
    );
    await page.waitForTimeout(100);

    // 1. Zero idle timers & webdriver determinism gate.
    const idle = await page.evaluate(() => ({
      adaptiveTimers: WaffleAdaptive.activeTimerCount(),
      sensorTimers: WaffleAdaptiveSensors.activeTimerCount(),
      webdriverDisabled: WaffleAdaptive.enabled(),
    }));
    assert.equal(idle.adaptiveTimers, 0, "zero adaptive timers at idle");
    assert.equal(idle.sensorTimers, 0, "zero sensor timers at idle");
    assert.equal(idle.webdriverDisabled, false, "adaptive auto-disables under webdriver");

    // 2. Real canvas drag pause-before-release on the demo PCB board.
    await openDemoBoard(page);
    await page.evaluate(() => {
      WaffleAdaptive.setTestEnabled(true);
      WaffleAdaptive.clear("all", {includeDomains: true});
    });

    const target = await findDraggablePartPoint(page);
    assert.ok(target, "found a draggable part on the demo PCB canvas");

    await page.mouse.move(target.x, target.y);
    await page.mouse.down();
    await page.mouse.move(target.x + 28, target.y + 18, {steps: 5});
    const dragKind = await page.evaluate(() => WaffleNavHost.drag()?.kind || null);
    assert.equal(dragKind, "move", "real canvas pointer drag entered host move drag");
    await page.waitForTimeout(160);
    await page.mouse.up();
    await page.waitForTimeout(30);

    const realDrag = await page.evaluate(() => ({
      buckets: WaffleAdaptive.timing.buckets(),
      sensorTimers: WaffleAdaptiveSensors.activeTimerCount(),
    }));
    const dragBucketKeys = Object.keys(realDrag.buckets).filter(k => k.startsWith("drag.pause"));
    assert.ok(dragBucketKeys.length >= 1, "real canvas drag recorded a drag.pause timing bucket");
    const dragSample = realDrag.buckets[dragBucketKeys[0]];
    assert.ok(dragSample.count >= 1, "drag.pause bucket recorded at least 1 sample");
    assert.ok(dragSample.p50 >= 80 && dragSample.p50 <= 1200, "drag.pause p50 reflects real ~160ms hold: " + dragSample.p50);
    assert.equal(realDrag.sensorTimers, 0, "zero sensor timers after real canvas drag release");

    // 3. Record timing / transitions / frecency (with privacy check), flush, and verify exports.
    const learned = await page.evaluate(() => {
      for (let i = 0; i < 14; i++) {
        WaffleAdaptive.timing.record("drag.pause", 100 + (i % 4) * 20, {tool: "move", pointerType: "mouse"});
      }
      for (let i = 0; i < 6; i++) {
        WaffleAdaptive.transitions.record("pcb:select", "pcb:route");
      }
      WaffleAdaptive.frecency.record("pcb:empty", "cmd:route", Date.now());
      WaffleAdaptive.frecency.record("pcb:empty", "net:SECRET_NET_123", Date.now());
      WaffleAdaptive.frecency.record("pcb:empty", "file:/Users/private/secret.PcbDoc", Date.now());
      WaffleAdaptive.flush();

      return {
        adaptiveTimers: WaffleAdaptive.activeTimerCount(),
        sensorTimers: WaffleAdaptiveSensors.activeTimerCount(),
        exported: WaffleAdaptive.exportHabits(),
        estExact: WaffleAdaptive.timing.estimate("drag.pause", {tool: "move", pointerType: "mouse", fallbackMs: 999}),
        estFallback: WaffleAdaptive.timing.estimate("drag.pause", {tool: "new-tool", pointerType: "mouse", fallbackMs: 999}),
        preds: WaffleAdaptive.transitions.predict("pcb:select"),
      };
    });

    assert.equal(learned.adaptiveTimers, 0, "zero adaptive timers after flush");
    assert.equal(learned.sensorTimers, 0, "zero sensor timers after flush");
    assert.ok(learned.estExact >= 90 && learned.estExact <= 190, "learned exact estimate in range: " + learned.estExact);
    assert.ok(learned.estFallback >= 90 && learned.estFallback <= 250 && learned.estFallback !== 999,
      "hierarchical pointerType fallback uses learned mouse distribution for new tools: " + learned.estFallback);
    assert.equal(learned.preds[0]?.to, "pcb:route");
    assert.doesNotMatch(learned.exported, /SECRET_NET_123/, "net names never enter habits export");
    assert.doesNotMatch(learned.exported, /secret\.PcbDoc/, "file paths never enter habits export");
    assert.doesNotMatch(learned.exported, /drag\.pause/, "timing data never enters habits export");

    // 4. Real Preferences search: open with no page ID, search "adaptive", verify match, then clear search.
    await page.evaluate(() => WafflePrefs.open());
    const dialog = page.getByRole("dialog", {name: "Preferences", exact: true});
    await dialog.waitFor({state: "visible"});
    const searchBox = dialog.locator("input.prf-search");
    await searchBox.fill("adaptive");
    await dialog.getByText("Enable adaptive processing", {exact: true}).waitFor({state: "visible", timeout: 10000});
    await searchBox.fill("");

    // 5. Preferences › Adaptive UI checks (all 6 default ON, master toggle, no duplicate .prf-status).
    await page.evaluate(() => WafflePrefs.open("adaptive"));
    await dialog.locator('.prf-page[data-shown="adaptive"]').waitFor();
    assert.equal(await dialog.locator(".prf-status").count(), 1, "exactly one .prf-status in Preferences dialog");

    const switches = dialog.locator('.prf-page input[role="switch"]');
    assert.equal(await switches.count(), 6, "master + 5 domain switches rendered");
    for (let i = 0; i < 6; i++) {
      assert.equal(await switches.nth(i).isChecked(), true, `switch ${i} defaults ON`);
    }

    // Toggle master OFF -> sub-switches disable; toggle back ON.
    await switches.nth(0).click();
    assert.equal(await switches.nth(1).isDisabled(), true, "sub-switches disable when master is OFF");
    await switches.nth(0).click();
    assert.equal(await switches.nth(1).isDisabled(), false, "sub-switches re-enable when master is ON");

    // 6. Click real "Clear timing data…" and "Clear all learned data…" (confirming WaffleShell.dialog danger button).
    const summaryItems = dialog.locator('.prf-page ul.ui-list li');
    const beforeClearTiming = await summaryItems.allTextContents();
    assert.ok(beforeClearTiming.some(t => /drag\.pause/.test(t)), "Learned summary shows drag.pause before Clear timing");

    await dialog.getByRole("button", {name: "Clear timing data…", exact: true}).click();
    await page.getByRole("dialog", {name: "Clear timing data?", exact: true}).getByRole("button", {name: "Clear timing data", exact: true}).click();
    await page.waitForFunction(() => !WaffleAdaptive.activeTimerCount(), null, {timeout: 5000});
    const afterClearTiming = await page.evaluate(() => ({
      bucketCount: Object.keys(WaffleAdaptive.timing.buckets()).length,
      adaptiveTimers: WaffleAdaptive.activeTimerCount(),
      sensorTimers: WaffleAdaptiveSensors.activeTimerCount(),
    }));
    assert.equal(afterClearTiming.bucketCount, 0, "Clear timing data clears timing buckets");
    assert.equal(afterClearTiming.adaptiveTimers, 0, "zero adaptive timers after Clear timing data");
    assert.equal(afterClearTiming.sensorTimers, 0, "zero sensor timers after Clear timing data");
    const afterTimingText = await summaryItems.allTextContents();
    assert.equal(afterTimingText.some(t => /drag\.pause/.test(t)), false, "drag.pause removed from summary after Clear timing data");
    assert.ok(afterTimingText.some(t => /contextual search item/.test(t)), "Habits survive Clear timing data");

    await dialog.getByRole("button", {name: "Clear all learned data…", exact: true}).click();
    const confirmDlg = page.getByRole("dialog", {name: "Clear all learned data?", exact: true});
    await confirmDlg.waitFor({state: "visible"});
    await confirmDlg.getByRole("button", {name: "Clear all learned data", exact: true}).click();
    await confirmDlg.waitFor({state: "hidden"});

    const afterClearAllText = await summaryItems.allTextContents();
    assert.deepEqual(afterClearAllText, [], "Clear all empties ul.ui-list: " + JSON.stringify(afterClearAllText));
    await dialog.locator(".ui-empty", {hasText: "Nothing learned yet"}).waitFor();
    const timersAfterClearAll = await page.evaluate(() => ({
      adaptiveTimers: WaffleAdaptive.activeTimerCount(),
      sensorTimers: WaffleAdaptiveSensors.activeTimerCount(),
    }));
    assert.equal(timersAfterClearAll.adaptiveTimers, 0, "zero adaptive timers after Clear all");
    assert.equal(timersAfterClearAll.sensorTimers, 0, "zero sensor timers after Clear all");

    // Close dialog via Escape -> zero active timers.
    await page.keyboard.press("Escape");
    await dialog.waitFor({state: "hidden"});
    await page.waitForTimeout(50);

    // 7. Reset All Settings clears in-memory stores & flush timer without resurrection.
    const afterReset = await page.evaluate(() => {
      WaffleAdaptive.timing.record("drag.pause", 220, {tool: "move", pointerType: "mouse"});
      WafflePrefsStorage.resetAll();
      WaffleAdaptive.flush();
      return {
        adaptiveTimers: WaffleAdaptive.activeTimerCount(),
        sensorTimers: WaffleAdaptiveSensors.activeTimerCount(),
        timingRaw: localStorage.getItem(WaffleAdaptive.TIMING_KEY),
        habitsRaw: localStorage.getItem(WaffleAdaptive.HABITS_KEY),
        buckets: Object.keys(WaffleAdaptive.timing.buckets()).length,
      };
    });
    assert.equal(afterReset.adaptiveTimers, 0, "zero adaptive timers after Reset All");
    assert.equal(afterReset.sensorTimers, 0, "zero sensor timers after Reset All");
    assert.equal(afterReset.timingRaw, null, "timing storage stays cleared after flush");
    assert.equal(afterReset.habitsRaw, null, "habits storage stays cleared after flush");
    assert.equal(afterReset.buckets, 0, "in-memory timing buckets stay cleared");

    assert.deepEqual(errors, [], "zero page errors: " + errors.join("; "));
    console.log("PASS browser-adaptive: idle load, real canvas drag pause, Preferences search, Clear timing/all UI, privacy boundary, and Reset All verified in Chromium");
  } finally {
    await context.close();
  }
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => ({channel: "chrome", headless: true}),
    browser => module.exports(browser),
    error => { console.error(error); process.exitCode = 1; }
  );
}
