"use strict";
// End-to-end Chromium verification of WaffleAdaptive, WaffleAdaptiveSensors, Preferences › Adaptive,
// privacy boundaries, Reset All cleanup, and the zero-idle-CPU / zero-idle-timer invariant.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const APP = pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href;

module.exports = async function adaptiveBrowser(browser) {
  const context = await browser.newContext({viewport: {width: 1280, height: 800}});
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  try {
    await page.goto(APP);
    await page.waitForFunction(() => globalThis.WaffleAdaptive && globalThis.WaffleAdaptiveSensors && globalThis.WafflePrefs, {timeout: 15000});
    const welcome = page.locator("dialog.sp-dialog[open]");
    if (await welcome.count()) {
      await page.keyboard.press("Escape");
      await welcome.waitFor({state: "hidden"});
    }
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

    // 2. Opt in, record timing / transitions / frecency (with privacy check), flush, and open Preferences › Adaptive.
    const learned = await page.evaluate(async () => {
      WaffleAdaptive.setTestEnabled(true);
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

      const exported = WaffleAdaptive.exportHabits();
      const estExact = WaffleAdaptive.timing.estimate("drag.pause", {tool: "move", pointerType: "mouse", fallbackMs: 999});
      const estFallback = WaffleAdaptive.timing.estimate("drag.pause", {tool: "new-tool", pointerType: "mouse", fallbackMs: 999});
      const preds = WaffleAdaptive.transitions.predict("pcb:select");

      await WafflePrefs.open("adaptive");
      return {
        adaptiveTimers: WaffleAdaptive.activeTimerCount(),
        sensorTimers: WaffleAdaptiveSensors.activeTimerCount(),
        exported,
        estExact,
        estFallback,
        preds,
      };
    });

    assert.equal(learned.adaptiveTimers, 0, "zero adaptive timers after flush");
    assert.equal(learned.sensorTimers, 0, "zero sensor timers after flush");
    assert.ok(learned.estExact >= 90 && learned.estExact <= 190, "learned exact estimate in range: " + learned.estExact);
    assert.equal(learned.estFallback, learned.estExact, "hierarchical pointerType fallback matches mouse distribution for new tools");
    assert.equal(learned.preds[0]?.to, "pcb:route");
    assert.doesNotMatch(learned.exported, /SECRET_NET_123/, "net names never enter habits export");
    assert.doesNotMatch(learned.exported, /secret\.PcbDoc/, "file paths never enter habits export");
    assert.doesNotMatch(learned.exported, /drag\.pause/, "timing data never enters habits export");

    // 3. Preferences › Adaptive UI checks (all 6 default ON, master toggle, no duplicate .prf-status).
    const dialog = page.getByRole("dialog", {name: "Preferences", exact: true});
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

    // Close dialog via Escape -> zero active timers.
    await page.keyboard.press("Escape");
    await dialog.waitFor({state: "hidden"});
    await page.waitForTimeout(50);

    // 4. Reset All Settings clears in-memory stores & flush timer without resurrection.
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
    console.log("PASS browser-adaptive: idle load, zero timers, privacy boundary, Preferences › Adaptive UI, and Reset All verified in Chromium");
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
