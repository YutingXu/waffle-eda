"use strict";
// The prompts that guard the user's work, by the label a person reads and the effect it has: Document changed on disk
// (Use disk version takes the file; browser-folder-outside-change.cjs presses Keep my changes) and closing an unsaved
// import (Keep for later keeps its private draft, Don’t save removes it). Each answer in a fresh page, opened through the geometry suite's fixtures.
const assert = require("node:assert/strict"), path = require("node:path"), {pathToFileURL} = require("node:url");
const {cases} = require("../support/dialog-geometry-native.cjs");
const waitForAsync = require("../support/wait-for-async.cjs");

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
    else await waitForAsync(page, async id => !(await WaffleFolderDrafts.storage.list("foreign-import-v1")).some(r => r.writer === id), id);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

module.exports = async browser => {
  await changedOnDisk(browser, "Use disk version");
  for (const answer of ["Keep for later", "Don’t save"]) await closeImport(browser, answer);
  console.log("PASS project prompts: Use disk version, Keep for later and Don’t save each do what they say");
};

if (require.main === module) require("../support/standalone-chromium.cjs")(
  () => process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"},
  browser => module.exports(browser),
  error => { console.error(error); process.exitCode = 1; });
