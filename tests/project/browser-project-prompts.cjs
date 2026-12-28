"use strict";
// The prompts that guard the user's work, by the label a person reads and the effect it has: Document changed on disk
// (Use disk version takes the file; browser-folder-outside-change.cjs presses Keep my changes) and closing an unsaved
// import (Keep for later keeps its private draft, Don’t save removes it), and every removal that nothing brings back (Cancel
// keeps it, the red answer removes it). Each answer in a fresh page, opened through the geometry suite's fixtures.
const assert = require("node:assert/strict"), path = require("node:path"), {pathToFileURL} = require("node:url");
const {cases} = require("../support/dialog-geometry-native.cjs");
const {waitUntil} = require("../support/page-checks.cjs");

async function fresh(browser) {
  const page = await browser.newPage({viewport:{width:1280, height:800}});
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("dialog", d => d.dismiss());
  await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
  await page.waitForFunction(() => globalThis.WaffleNavHost);
  if (!await page.locator("dialog.sp-dialog[open]").isVisible())
    await page.evaluate(async () => { const s = await WaffleLazy.need("WaffleStartPage"); if (!s.isOpen()) s.open(); });
  await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
  await page.locator("#doc-name", {hasText:"Sensor board"}).waitFor();
  const open = name => cases(page, "light").find(test => test.name === name).open();
  return {page, errors, open};
}

async function changedOnDisk(browser, answer) {
  const {page, errors, open} = await fresh(browser);
  try {
    await open("Externally edited native project member review");
    // The fixture halves the grid here and doubles it on disk.
    const edited = await page.evaluate(() => WaffleNavHost.doc().grid);
    await page.getByRole("dialog", {name:"Document changed on disk"}).getByRole("button", {name:answer, exact:true}).click();
    await page.waitForFunction(() => !WaffleNavHost.folderProject().conflicts.size).catch(async e => { throw Error(answer + ": " + JSON.stringify(await page.evaluate(() => ({status: document.getElementById("status")?.textContent, conflicts: WaffleNavHost.folderProject().conflicts.size, open: [...document.querySelectorAll("dialog[open]")].map(d => d.querySelector("h2")?.textContent)})))); });
    const grid = await page.evaluate(() => WaffleNavHost.doc().grid);
    assert.ok(Math.abs(grid - edited * 4) < 1e-9, answer + " takes the grid written on disk");
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

async function closeImport(browser, answer) {
  const {page, errors, open} = await fresh(browser);
  try {
    await open("Close an unsaved imported design");
    const id = await page.evaluate(() => WaffleNavHost.importSession().id);
    const kept = () => page.evaluate(async id => (await WaffleFolderDrafts.storage.list("foreign-import-v1")).some(r => r.writer === id), id);
    assert.equal(await kept(), true, "the import has its private draft before the answer");
    await page.getByRole("dialog", {name:/^Save changes to “.+” before closing\?$/}).getByRole("button", {name:answer, exact:true}).click();
    assert.equal(await page.evaluate(() => geometryDraftReview), true);
    if (answer === "Keep for later") assert.equal(await kept(), true, "Keep for later keeps the private draft");
    else await waitUntil(page, async id => !(await WaffleFolderDrafts.storage.list("foreign-import-v1")).some(r => r.writer === id), id);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

async function removals(browser) {
  const {page, errors, open} = await fresh(browser);
  try {
    const question = title => page.getByRole("dialog", {name:title});
    const asks = async (name, press, title, answer, count) => {
      const before = await count();
      assert.ok(before > 0, name + ": there is something to remove");
      await press(); await question(title).getByRole("button", {name:"Cancel", exact:true}).click();
      await question(title).waitFor({state:"detached"});
      assert.equal(await count(), before, name + ": Cancel keeps it");
      await press();
      assert.equal(await question(title).getByRole("button", {name:answer, exact:true}).getAttribute("data-variant"), "danger", name + ": the answer is red");
      await question(title).getByRole("button", {name:answer, exact:true}).click();
      for (let left = 100; await count() >= before; left--) {
        assert.ok(left, name + ": " + answer + " removes it");
        await page.waitForTimeout(50);
      }
    };
    await page.evaluate(async () => {
      await WaffleNavHost.edit(() => { WaffleNavHost.project().name += " 2"; }, "Rename");
      for (const label of ["checkpoint", "checkpoint 2"]) {
        await WaffleAutosave.save("checkpoint", true, {label});
        await new Promise(done => setTimeout(done, 1100));
      }
    });
    await page.evaluate(() => WaffleNavHost.act("recover"));
    const row = page.locator("dialog.recover-browser .ui-row").first();
    await row.waitFor();
    const times = await page.locator("dialog.recover-browser .ui-row-title").allTextContents();
    assert.equal(new Set(times).size, times.length, "snapshots of one minute are told apart: " + times.join(", "));
    await asks("a snapshot", async () => { await row.hover(); await row.getByRole("button", {name:"Delete…", exact:true}).click(); },
      /^Delete the snapshot of .+\?$/, "Delete", () => page.evaluate(async () => (await WaffleAutosave.list()).length));
    await page.keyboard.press("Escape");
    const habits = () => page.evaluate(() => WaffleRouteHabits.load(WaffleNavHost.project()).corners["45"]);
    await page.evaluate(async () => {
      (await WaffleLazy.need("WafflePrefs")).open("routing");
    });
    await page.getByRole("button", {name:"Reset habits…", exact:true}).waitFor();
    await page.evaluate(() => WaffleRouteHabits.save(WaffleNavHost.project(), {...WaffleRouteHabits.empty(), corners:{"45":9}}));
    await asks("routing habits", () => page.getByRole("button", {name:"Reset habits…", exact:true}).click(), "Reset routing habits?", "Reset habits", habits);
    await page.evaluate(async () => {
      (await WaffleLazy.need("WaffleThemes")).saveUser({...WaffleThemes.get("dark").doc, name:"Mine"});
      WafflePrefs.open("appearance");
    });
    await asks("a theme of the user's own", async () => { await page.locator(".thg-card", {hasText:"Mine"}).hover(); await page.locator(".thg-remove").click(); }, "Remove the theme Mine?", "Remove",
      () => page.evaluate(() => WaffleThemes.list().filter(theme => theme.source === "user").length));
    await page.evaluate(() => WafflePrefs.close?.());
    const clips = () => page.evaluate(() => WaffleClipHistory.list().length);
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleClipHistory");
      const host = WaffleNavHost, parts = host.doc().items.filter(item => item.kind === "part");
      for (const part of parts.slice(0, 2)) { host.select([part.id], part.id); host.act("copy"); await new Promise(done => setTimeout(done, 100)); }
      WaffleClipHistory.pin(WaffleClipHistory.list()[0].id, true);
      host.act("clipboard-panel");
    });
    await asks("the clipboard history", () => page.locator(".clip-clear").click(), "Clear the clipboard history?", "Clear", clips);
    assert.equal(await clips(), 1, "a pinned clip stays");
    await asks("a pinned clip", async () => { await page.locator(".clip-item").hover(); await page.locator(".clip-item .clip-delete").click(); }, /^Delete “.+”\?$/, "Delete", clips);
    await open("Private imported drafts recovery");
    const draft = page.locator(".foreign-import-draft").first();
    await asks("an imported draft", async () => { await draft.hover(); await draft.getByRole("button", {name:"Discard draft…", exact:true}).click(); },
      /^Discard the draft of “.+”\?$/, "Discard draft", () => page.evaluate(async () => (await WaffleFolderDrafts.storage.list("foreign-import-v1")).length));
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

module.exports = async browser => {
  await removals(browser);
  await changedOnDisk(browser, "Use disk version");
  for (const answer of ["Keep for later", "Don’t save"]) await closeImport(browser, answer);
  console.log("PASS project prompts: Use disk version, Keep for later and Don’t save each do what they say; a snapshot, an imported draft, learned habits, a theme and a kept clip go only after a yes");
};

if (require.main === module) require("../support/standalone-chromium.cjs")(
  () => process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"},
  browser => module.exports(browser),
  error => { console.error(error); process.exitCode = 1; });
