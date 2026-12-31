"use strict";
// The History dock's pager, before/after tiles, preview, keyboard and restore.
const assert = require("node:assert/strict");
const S = require("../support/docs-family-ui.cjs");

module.exports = async function visualHistoryUI(browser) {
  const page = await S.editor(browser);
  try {
    await S.savedViewsProject(page);
    await page.evaluate(() => {
      const h = WaffleNavHost;
      for (let i = 0; i < 5; i++) { const n = {id:Waffle.id(), kind:"netlabel", x:10 + i * 5, y:16, text:"N" + i}; h.edit(() => h.doc().items.push(n), "Place net label N" + i, new Set([n.id])); }
      h.act("undo"); h.act("undo");
    });
    await page.evaluate(async () => {
      (await WaffleLazy.need("WafflePrefs")).set("butter.visualHistory", false);
      WaffleNavHost.act("history-panel");
    });
    const panel = page.locator('.ui-dock-panel[data-dock="history"]');
    const pager = panel.locator(".hist-scrub .ui-pager");
    await pager.waitFor();
    await panel.locator(".hist-rail .hist-row.ui-row").first().waitFor();
    assert.equal(await pager.locator(".ui-pager-position").textContent(), "4 of 6", "the current state, counted from the start");
    assert.equal(await panel.locator(".hist-rail .hist-row.is-current .ui-row-title").textContent(), "Place net label N2");
    assert.ok(await panel.locator(".hist-rail .hist-mini").count() >= 2, "before and after tiles");

    // A click previews; the preview shows its actions under the art; the pager follows.
    await panel.locator('.hist-row[data-index="2"]').click();
    await panel.locator(".hist-design-preview[data-ready=true]").waitFor();
    assert.equal(await pager.locator(".ui-pager-position").textContent(), "3 of 6");
    for (const name of ["Compare with now", "Fork here", "Restore"]) await panel.getByRole("button", {name, exact:true}).waitFor();
    assert.equal(await panel.getByRole("button", {name:"Restore", exact:true}).getAttribute("data-variant"), "primary");

    // Step with the pager: next previews the following state.
    await pager.getByRole("button", {name:"Next step"}).click();
    await page.waitForFunction(() => document.querySelector(".hist-preview strong")?.textContent === "Place net label N2");
    assert.equal(await pager.locator(".ui-pager-position").textContent(), "4 of 6");

    // Keyboard: Home previews the start; Escape closes the preview.
    await panel.locator(".ui-dock-list").first().focus();
    await page.keyboard.press("Home");
    await panel.locator(".hist-preview:not([hidden])").waitFor();
    await page.keyboard.press("Escape");
    await panel.locator(".hist-preview").waitFor({state:"hidden"});
    assert.equal(await panel.locator(".hist-position").textContent(), "Current design");

    // Git commits that arrive while a step or a commit is previewed come in before it: the pager stays with it.
    // (Only the panel's own request is held back. The History button reads the log ahead as well, and may ask first.)
    await page.evaluate(() => {
      const commit = (revision, subject) => ({revision:revision.repeat(4), subject, author:"Fixture Author", date:"2026-11-20T12:00:00Z", parents:[]});
      const pages = window.logPages = [[commit("1234567890", "Edit labels")], [commit("abcdef1234", "Add labels")]];
      window.WaffleHost = {folderGitGrant:"visual-history", projectGeneration:1, gitQuery:async (op, {skip} = {}) => op === "projectLog" && (skip === undefined ? {commits:[], more:false}
        : new Promise(resolve => { window.answerLog = () => { delete window.answerLog; resolve({commits:pages[skip], more:!skip, snapshot:"log"}); }; }))};
      WaffleNavHost.act("undo");
    });
    const position = () => pager.locator(".ui-pager-position").textContent(), place = () => panel.locator(".hist-position").textContent();
    const answer = async last => {
      await page.waitForFunction(() => window.answerLog);
      await page.evaluate(() => answerLog());
      await page.waitForFunction(last => document.querySelector(".hist-scrub input").max === last, last);
    };
    await page.waitForFunction(() => window.answerLog);
    await panel.locator('.hist-row[data-index="1"]').click();
    assert.equal(await position(), "2 of 6");
    await answer("6");
    assert.deepEqual([await position(), await place()], ["3 of 7", "Place net label N0"]);
    await panel.locator(".hist-scrub input").focus();
    await page.keyboard.press("Home");
    assert.deepEqual([await position(), await place()], ["1 of 7", "Edit labels · 1234567"]);
    await panel.getByRole("button", {name:"Older commits", exact:true}).click();
    await answer("7");
    assert.deepEqual([await position(), await place()], ["2 of 8", "Edit labels · 1234567"]);
    // The log is read again once a branch was made from the commit: others may be the newest then.
    await page.evaluate(() => {
      logPages[0].unshift(...["fedcba9876", "0fedcba987"].map(id => ({...logPages[0][0], revision:id.repeat(4), subject:"Newer"})));
      window.WaffleGitPicker = {...WaffleGitPicker, createBranch:async (commit, {done}) => done()};
      const branch = [...document.querySelectorAll(".hist-controls button")].find(b => b.textContent === "Create Git branch…");
      branch.disabled = false; branch.click(); // (the fixture has no design to read at that commit)
    });
    await answer("8");
    assert.deepEqual([await position(), await place()], ["1 of 9", "Edit labels · 1234567"]);
    await page.evaluate(() => { WaffleNavHost.act("history-panel"); WaffleNavHost.act("history-panel"); });
    await page.waitForFunction(() => document.querySelector(".hist-position").textContent === "Current design");
    assert.equal(await position(), "6 of 9", "a panel opened again shows the current state");
    await page.evaluate(() => { delete window.WaffleHost; WaffleNavHost.act("redo"); });
    await page.waitForFunction(() => document.querySelector(".hist-scrub input").max === "5");

    // Restore applies as one more undoable edit.
    const before = await page.evaluate(() => WaffleNavHost.undoSteps().history.length);
    await panel.locator('.hist-row[data-index="1"]').click();
    await panel.locator(".hist-design-preview[data-ready=true]").waitFor();
    await panel.getByRole("button", {name:"Restore", exact:true}).click();
    await page.waitForFunction(n => WaffleNavHost.undoSteps().history.length !== n, before);
    assert.deepEqual(page.errors, []);
    console.log("PASS the History dock: pager with slider, library rows with tiles, preview actions, pager and key stepping, restore");
  } finally { await page.close(); }
};

if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  (async () => {
    const browser = await chromium.launch({...(process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"}), args:["--allow-file-access-from-files"]});
    try { await module.exports(browser); } finally { await browser.close(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
