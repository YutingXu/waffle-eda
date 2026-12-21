"use strict";
// Saved views panel: flag off stays cold; the Views panel lists,
// captures, renames, applies, reports partial and missing states, exports and presents.
const assert = require("node:assert/strict");
const S = require("../support/docs-family-ui.cjs");

module.exports = async function savedViewsUI(browser) {
  const page = await S.editor(browser);
  try {
    await S.savedViewsProject(page);
    assert.deepEqual(await S.commands(page, "butter.savedViews."), [], "flag off registers nothing");
    assert.ok(!page.scripts.some(n => ["views-panel.js", "docs-family.js"].includes(n)), "flag off loads no family UI");
    await S.enable(page, ["savedViews"]);
    assert.equal(await page.evaluate(() => WafflePrefs.get("butter.slides")), true, "Slides is on by default");
    const ids = await S.commands(page, "butter.savedViews.");
    assert.ok(ids.includes("butter.savedViews.panel") && ids.includes("butter.savedViews.capture-current"));
    assert.ok(!page.scripts.includes("views-panel.js"), "the panel loads only when opened");

    // The default pair, Saved views and Slides: one Views panel with a tab for each.
    await S.run(page, "butter.savedViews.panel");
    const panel = page.locator(".panel-views"), pane = panel.locator("[data-pane=views]");
    await pane.locator(".ui-row").first().waitFor();
    assert.equal(await panel.locator("#views-heading").textContent(), "Views");
    assert.equal(await panel.locator(".ui-tabs").isHidden(), false, "two features, a tab strip");
    assert.equal(await panel.getByRole("tab", {name:"Saved views"}).getAttribute("aria-selected"), "true");
    await panel.getByRole("tab", {name:"Slides"}).click();
    const slidesPane = panel.locator("[data-pane=slides]");
    await slidesPane.locator(".ui-empty", {hasText:"No slides"}).waitFor();
    assert.match(await slidesPane.locator(".ui-empty").textContent(), /saved view/, "with Saved views on, a slide can show a saved view");
    await slidesPane.getByRole("button", {name:"Add saved view…", exact:true}).waitFor();
    await panel.getByRole("tab", {name:"Saved views"}).click();
    await pane.locator(".ui-row").first().waitFor();

    // Turning Slides off leaves one feature: the panel stays, without a tab strip.
    await page.evaluate(() => WafflePrefs.set("butter.slides", false));
    await panel.locator(".ui-tabs").waitFor({state:"hidden"});
    assert.equal(await panel.locator("#views-heading").textContent(), "Views");
    assert.equal(await panel.locator(".ui-tabs").isHidden(), true, "one feature, no tab strip");
    assert.deepEqual(await pane.locator(".ui-row .ui-row-title").allTextContents(), ["Copper probe", "Schematic signal"]);
    assert.match(await pane.locator(".ui-status-line").textContent(), /2 views/);

    // Capture current view loads the panel before it starts the write.
    const captured = await page.evaluate(async () => {
      const h = WaffleNavHost, panel = WaffleViewsPanel, calls = [];
      const run = WaffleKeymap.commands().find(c => c.id === "butter.savedViews.capture-current").run;
      try {
        for (const switchTab of [true,false]) {
          let resume;
          const opened = new Promise(ready => {
            globalThis.WaffleViewsPanel = {...panel, open:() => new Promise(resolve => { resume = resolve; ready(); }),
              captureView:() => calls.push(switchTab)};
          });
          run();
          await opened;
          if (switchTab) await h.selectDocument(h.project().documents.find(d => d !== h.doc()).id);
          resume(true);
          await Promise.resolve();
        }
      } finally { globalThis.WaffleViewsPanel = panel; }
      return calls;
    });
    assert.deepEqual(captured, [false], "only an uninterrupted command can capture the active view");
    // Apply: the row becomes current and the board camera moves.
    await pane.locator(".ui-row").first().click();
    await page.waitForFunction(() => WaffleNavHost.currentId() === "board");
    await pane.locator(".ui-row[aria-current=true]").waitFor();

    // Capture opens an inline rename; Enter commits one Undo step each.
    const undo = () => page.evaluate(() => WaffleNavHost.undoSteps().history.length);
    const before = await undo();
    await pane.getByRole("button", {name:"Save view", exact:true}).click();
    const field = pane.getByRole("textbox", {name:"View name"});
    await field.waitFor();
    await field.fill("Probe close-up");
    await field.press("Enter");
    await pane.locator(".ui-row-title", {hasText:"Probe close-up"}).waitFor();
    assert.equal(await undo(), before + 2, "capture and rename are one step each");

    // Partial: a highlighted object is gone; the notice says so and navigation stays.
    await page.evaluate(() => {
      const h = WaffleNavHost, d = h.project().documents.find(x => x.kind === "pcb"), it = d.items.find(i => i.id === "run");
      h.edit(() => d.items.splice(d.items.indexOf(it), 1), "Delete track", new Set(["run"]));
    });
    await pane.locator(".ui-row").first().click();
    await pane.locator(".ui-notice", {hasText:"missing"}).waitFor();

    // Keyboard: arrows move, F2 renames, Escape cancels, Delete removes (Undo restores).
    await pane.locator(".ui-list").focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("F2");
    await pane.getByRole("textbox", {name:"View name"}).press("Escape");
    const count = await pane.locator(".ui-row").count();
    await page.keyboard.press("Delete");
    await page.waitForFunction(n => document.querySelectorAll(".panel-views [data-pane=views] .ui-row").length === n - 1, count);
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await page.waitForFunction(n => document.querySelectorAll(".panel-views [data-pane=views] .ui-row").length === n, count);

    // The row menu shows the list's keys from the keymap, and a rebinding moves the key and the hint.
    const hints = async () => {
      await pane.locator(".ui-row").first().click({button:"right"});
      const menu = page.locator(".nav-menu[role=menu]").last();
      await menu.waitFor();
      const out = await menu.locator("[role=menuitem]").evaluateAll(items => Object.fromEntries(items.map(item =>
        [item.querySelector(":scope > span")?.textContent, item.querySelector(":scope > .ui-shortcut")?.dataset.binding || null])));
      await page.keyboard.press("Escape");
      await menu.waitFor({state:"detached"});
      return out;
    };
    const keys = await hints();
    assert.deepEqual([keys["Rename"], keys["Copy link"], keys["Remove"], keys["Go to view"]], ["F2", "Mod+C", "Backspace", null]);
    await page.evaluate(() => WaffleKeymap.setBindings("views-rename", ["Shift+F2"]));
    assert.equal((await hints())["Rename"], "Shift+F2", "the menu hint follows the rebinding");
    await pane.locator(".ui-list").focus();
    await page.keyboard.press("Shift+F2");
    await pane.getByRole("textbox", {name:"View name"}).press("Escape");
    await page.evaluate(() => WaffleKeymap.resetCommand("views-rename"));

    // Context menu: a right-click on a row opens its menu 2 px up and left of the pointer; Escape closes it.
    // A right-click on an unselected row selects it, so the row the menu acts on reads selected.
    {
      const rows = pane.locator(".ui-row[data-id]"), selected = () => rows.evaluateAll(list => list.map(r => r.getAttribute("aria-selected")));
      await rows.first().click();
      await page.waitForFunction(() => document.querySelector(".panel-views [data-pane=views] .ui-row[data-id]")?.matches("[aria-selected=true][aria-current=true]"));
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const name = await rows.nth(1).locator(".ui-row-title").textContent();
      const box = await rows.nth(1).boundingBox(), at = [Math.round(box.x + 24), Math.round(box.y + box.height / 2)];
      await page.mouse.click(...at, {button:"right"});
      const menu = page.locator(".nav-menu[role=menu]", {has:page.getByRole("menuitem", {name:"Go to view", exact:true})});
      await menu.waitFor();
      assert.equal(await menu.getAttribute("aria-label"), name);
      assert.deepEqual((await selected()).slice(0, 2), ["false", "true"], "the right-clicked row reads selected while its menu is open");
      assert.deepEqual(await menu.evaluate(node => [parseFloat(node.style.left), parseFloat(node.style.top)]), [at[0] - 2, at[1] - 2],
        "a saved view's context menu starts 2 px up and left of the pointer");
      await page.keyboard.press("Escape");
      await menu.waitFor({state:"hidden"});
      assert.deepEqual((await selected()).slice(0, 2), ["false", "true"], "the right-clicked row stays selected after its menu closes");
      assert.equal(await rows.nth(1).evaluate(node => node === document.activeElement), true, "Escape returns focus to the right-clicked row");
      for (const key of ["Shift+F10", "ContextMenu"]) {
        await page.keyboard.press(key);
        await menu.waitFor();
        assert.equal(await menu.getAttribute("aria-label"), name);
        const pos = await menu.evaluate(node => [parseFloat(node.style.left), parseFloat(node.style.top)]);
        assert.ok(Math.abs(pos[0] - (box.x + 8)) < 0.05, `${key} menu hangs from row left without pointer inset (${pos[0]} vs ${box.x + 8})`);
        assert.ok(Math.abs(pos[1] - (box.y + box.height)) < 0.05, `${key} menu hangs flush below the row (${pos[1]} vs ${box.y + box.height})`);
        await page.keyboard.press("Escape");
        await menu.waitFor({state:"hidden"});
        assert.equal(await rows.nth(1).evaluate(node => node === document.activeElement), true, `${key} menu Escape returns focus to the row`);
      }
      // After removing the focused row, Shift+F10 on .ui-list falls back to the remaining row instead of dropping the key.
      const beforeRemove = await rows.count();
      await page.keyboard.press("Delete");
      await page.waitForFunction(n => document.querySelectorAll(".panel-views [data-pane=views] .ui-row").length === n - 1, beforeRemove);
      await pane.locator(".ui-list").focus();
      await page.keyboard.press("Shift+F10");
      await menu.waitFor();
      await page.keyboard.press("Escape");
      await menu.waitFor({state:"hidden"});
      await page.evaluate(() => WaffleNavHost.act("undo"));
      await page.waitForFunction(n => document.querySelectorAll(".panel-views [data-pane=views] .ui-row").length === n, beforeRemove);
    }

    // Export: progress while the PDF is prepared, then a receipt.
    const [download] = await Promise.all([page.waitForEvent("download"), pane.getByRole("button", {name:"Export PDF…"}).click()]);
    assert.match(download.suggestedFilename(), /Saved views\.pdf$/);

    // Presentation: the shared floating bar steps with keys and ends with Escape.
    await pane.getByRole("button", {name:"Present", exact:true}).click();
    const bar = page.locator(".docs-stage-bar");
    await bar.waitFor();
    assert.equal(await page.evaluate(() => document.documentElement.dataset.presenting), "views");
    await page.waitForFunction(() => document.querySelector(".docs-stage-bar .ui-pager-position").textContent === "1 of 3");
    await page.keyboard.press("ArrowRight");
    await page.waitForFunction(() => document.querySelector(".docs-stage-bar .ui-pager-position").textContent === "2 of 3");
    await page.keyboard.press("End");
    await page.waitForFunction(() => document.querySelector(".docs-stage-bar .ui-pager-position").textContent === "3 of 3");
    assert.equal(await bar.getByRole("button", {name:"Next view"}).isDisabled(), true, "the end disables next");
    await page.keyboard.press("Escape");
    await bar.waitFor({state:"detached"});
    assert.equal(await page.evaluate(() => document.documentElement.dataset.presenting ?? null), null);

    // Empty: removing every view leaves one action.
    await page.evaluate(async () => { for (const v of [...WaffleNavHost.project().savedViews]) await WaffleButterEditor.apply("butter.savedViews.remove", {id:v.id}); });
    await pane.locator(".ui-empty", {hasText:"No saved views"}).waitFor();
    assert.equal(await pane.getByRole("button", {name:"Present", exact:true}).isDisabled(), true);

    // Flag off closes the panel.
    await page.evaluate(() => WafflePrefs.set("butter.savedViews", false));
    await panel.waitFor({state:"hidden"});
    assert.deepEqual(page.errors, []);
    console.log("PASS saved views panel: cold default, list, capture and rename, partial notice, keys, export, presentation, empty, flag off");
  } finally { await page.close(); }
};

if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  (async () => {
    const browser = await chromium.launch({...(process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"}), args:["--allow-file-access-from-files"]});
    try { await module.exports(browser); } finally { await browser.close(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
