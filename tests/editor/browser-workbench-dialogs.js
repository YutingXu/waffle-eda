"use strict";

// Workbench dialogs through their real builds (WaffleShell.dialog): Window › Layouts › Manage… deletes a saved
// layout from its row, Save current… refuses an empty name and keeps the dialog open with the reason in the note's
// place, and Help › Check for updates… enables Check now only while Check daily is on.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const index = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;

module.exports = async function workbenchDialogs(browser) {
  const page = await browser.newPage({locale:"en-US"}), errors = [];
  page.setDefaultTimeout(8000);
  page.on("pageerror", error => errors.push(error.message));
  try {
    await page.route(/^https?:/i, route => route.abort());
    await page.addInitScript(() => {
      if (self !== top) return;
      localStorage.setItem("atrium.prefs", JSON.stringify({format:"atrium-prefs", version:1, values:{"general.startPage":"never", "general.updateCheck":false}}));
    });
    await page.goto(index);
    await page.waitForFunction(() => !!globalThis.WaffleNavHost && !!globalThis.WafflePrefs);

    // Workspace layouts: Delete removes the row and the stored layout; the other stays.
    await page.evaluate(() => WafflePrefs.set("workbench.layouts", {
      "Review wide":{v:1, name:"Review wide", areas:{left:[], right:[], bottom:[]}},
      "Two monitors":{v:1, name:"Two monitors", areas:{left:[], right:[], bottom:[]}}}));
    await page.evaluate(() => WaffleNavHost.act("layout-manage"));
    const layouts = page.getByRole("dialog", {name:"Workspace layouts", exact:true});
    await layouts.getByRole("listitem").filter({hasText:"Review wide"}).hover();
    await layouts.getByRole("button", {name:"Delete Review wide", exact:true}).click();
    await page.getByRole("dialog", {name:"Delete the layout Review wide?", exact:true}).getByRole("button", {name:"Delete", exact:true}).click();
    await layouts.getByRole("listitem").filter({hasText:"Review wide"}).waitFor({state:"detached"});
    assert.deepEqual(await page.evaluate(() => Object.keys(WafflePrefs.get("workbench.layouts"))), ["Two monitors"], "Delete removes the stored layout");
    assert.equal(await layouts.getByRole("listitem").count(), 1, "the other saved layout stays listed");
    await layouts.getByRole("button", {name:"Close", exact:true}).click();
    await layouts.waitFor({state:"detached"});

    // Save current layout: an empty name is refused; the dialog stays open and says why where the note was.
    await page.evaluate(() => WaffleNavHost.act("layout-save"));
    const save = page.getByRole("dialog", {name:"Save current layout", exact:true});
    const name = save.getByRole("textbox", {name:"Layout name", exact:true});
    await name.fill("   ");
    await save.getByRole("button", {name:"Save", exact:true}).click();
    await save.getByRole("alert").filter({hasText:"Enter a name."}).waitFor();
    assert.equal(await name.getAttribute("aria-invalid"), "true", "the refused field is marked invalid");
    assert.ok(await save.isVisible(), "a refused name keeps the dialog open");
    assert.equal(await save.getByText("Saved with your preferences", {exact:false}).count(), 0, "the error takes the note's place");
    await name.fill("Desk");
    assert.ok(await save.getByText("Saved with your preferences", {exact:false}).isVisible(), "typing brings the note back");
    await save.getByRole("button", {name:"Cancel", exact:true}).click();
    await save.waitFor({state:"detached"});
    assert.deepEqual(await page.evaluate(() => Object.keys(WafflePrefs.get("workbench.layouts"))), ["Two monitors"], "nothing was saved");

    // Check for updates: Check now follows Check daily, and the switch stores the preference.
    await page.evaluate(() => WaffleNavHost.act("check-updates"));
    const updates = page.getByRole("dialog", {name:"Check for updates", exact:true});
    const daily = updates.getByRole("switch", {name:"Check daily", exact:true}), now = updates.getByRole("button", {name:"Check now", exact:true});
    assert.equal(await daily.isChecked(), false);
    assert.equal(await now.isDisabled(), true, "Check now is off while daily checks are off");
    await daily.click();
    assert.equal(await now.isDisabled(), false, "turning Check daily on enables Check now");
    assert.equal(await page.evaluate(() => WafflePrefs.get("general.updateCheck")), true, "the switch stores the preference at once");
    await daily.click();
    assert.equal(await now.isDisabled(), true, "turning it off disables Check now again");
    assert.equal(await page.evaluate(() => WafflePrefs.get("general.updateCheck")), false);
    await updates.getByRole("button", {name:"Close", exact:true}).click();
    assert.deepEqual(errors, []);
    console.log("PASS workbench dialogs: Delete in Workspace layouts, an empty layout name refused, Check daily enables Check now");
  } finally { await page.close(); }
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"},
    browser => module.exports(browser),
    error => {console.error(error); process.exitCode = 1;});
}
