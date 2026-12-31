"use strict";
// Add components to a library… on a real Altium project: from its import report, reviewed, saved in a folder that the
// browser may write to (a real directory handle), and found there again the second time.
const assert = require("node:assert/strict"), path = require("node:path");
const serveApp = require("../support/browser-app-server.cjs");

module.exports = async function libraryHarvest(browser, shot = async () => {}) {
  const server = await serveApp(), page = await browser.newPage({viewport: {width: 1280, height: 800}}), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(20000);
  const review = page.getByRole("dialog", {name: "Add components to a library", exact: true});
  const button = (scope, name) => scope.getByRole("button", {name, exact: typeof name === "string"});
  try {
    await page.addInitScript(() => {
      // The picker gives a directory of the browser's own file system: the handle, its permission and its files are real.
      const real = async () => (await navigator.storage.getDirectory()).getDirectoryHandle("Lab parts", {create: true});
      window.showDirectoryPicker = real;
    });
    await page.goto(server.url);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project);
    const dir = path.join(__dirname, "../fixtures/altium/pidp11-io-expander/");
    await page.evaluate(() => { const i = document.createElement("input"); i.type = "file"; i.multiple = true; i.id = "harvest-files"; document.body.append(i); });
    await page.locator("#harvest-files").setInputFiles(["PCB-PiDP11IOExpander.PrjPcb", "PiDP11IOExpander.SchDoc", "PiDP11IOExpander.PcbDoc"].map(n => dir + n));
    await page.evaluate(() => WaffleNavHost.openFiles([...document.getElementById("harvest-files").files]));
    const report = page.locator(".import-report:visible");
    await report.waitFor();
    const before = await page.evaluate(() => JSON.stringify(WaffleNavHost.project().library));
    await button(report, "Add components to a library…").click();
    await review.locator("tbody tr").first().waitFor();
    const rows = await review.locator("tbody tr").count(), add = button(review, /^Add \d+ components?$/);
    assert.ok(rows > 5);
    assert.ok(await add.isDisabled(), "nothing can be added before a library is chosen");
    await shot(page, "1-open");
    await review.getByRole("combobox", {name: "Library", exact: true}).selectOption("@new");
    await review.locator("tbody input:checked").first().waitFor();
    const chosen = await review.locator("tbody input:checked").count();
    assert.equal(chosen, rows, "each component of this project is complete");
    assert.equal(await add.textContent(), "Add " + rows + " components");
    await shot(page, "2-chosen");
    const files = () => page.evaluate(async () => {
      const lib = await (await navigator.storage.getDirectory()).getDirectoryHandle("Lab parts"), names = [];
      for await (const entry of lib.values()) if (entry.kind === "directory") for await (const file of entry.values()) names.push(entry.name + "/" + file.name);
      return names;
    });
    assert.deepEqual(await files(), [], "nothing is written before Add");
    await review.locator("tbody input").first().uncheck();
    await add.click();
    await review.waitFor({state: "detached"});
    assert.equal((await files()).length, rows - 1);
    await page.locator("tr.lib-ws-row:visible").first().waitFor();
    await shot(page, "3-library");
    assert.equal(await page.evaluate(() => JSON.stringify(WaffleNavHost.project().library)), before, "the project is as it was");

    // Again, by the command: what is there is said, and only the rest can be ticked.
    await page.evaluate(() => WaffleNavHost.act("library-harvest"));
    await review.locator("tbody tr").first().waitFor();
    await review.getByRole("combobox", {name: "Library", exact: true}).selectOption({label: "Lab parts"});
    await review.getByText("In the library", {exact: true}).first().waitFor();
    assert.equal(await review.locator("tbody input:disabled").count(), rows - 1);
    assert.equal(await review.locator("tbody input:checked").count(), 1);
    await shot(page, "4-again");
    await page.keyboard.press("Escape");
    await review.waitFor({state: "detached"});

    // The desktop app has a library of the user's own. It is made by the first Add, not by looking, and what the
    // folder refuses is named while the rest is saved.
    await page.evaluate(() => {
      const kept = globalThis.keptFiles = new Map(); globalThis.made = 0;
      globalThis.WaffleHost = {personalLibraryFolder: async create => { if (create) made++; return made ? {grant: "mine", name: "My library", root: "/Documents/My library"} : null; },
        libraryFolderList: async () => ({root: "/Documents/My library", entries: [...kept].map(([path, text]) => ({path, size: text.length, mtime: 1}))}),
        libraryFolderRead: async (grant, paths) => paths.map(p => ({data: btoa(unescape(encodeURIComponent(kept.get(p))))})),
        libraryFolderWrite: async (grant, path, text) => { if (!kept.size && !globalThis.refused) { globalThis.refused = 1; throw Error("The disk is full."); } kept.set(path, text); return true; }};
    });
    await page.evaluate(() => WaffleNavHost.act("library-harvest"));
    await review.locator("tbody input:checked").first().waitFor();
    assert.equal(await review.getByRole("combobox", {name: "Library", exact: true}).locator("option:checked").textContent(), "My library");
    assert.equal(await page.evaluate(() => made), 0, "looking makes no folder");
    await button(review, "Add " + rows + " components").click();
    await review.getByText("1 component was not added.", {exact: true}).waitFor();
    assert.ok((await review.textContent()).includes("The disk is full."));
    assert.equal(await page.evaluate(() => keptFiles.size), rows - 1);
    await shot(page, "5-refused");
    await button(review, "Add 1 component").click();
    await review.waitFor({state: "detached"});
    assert.equal(await page.evaluate(() => keptFiles.size), rows);
    assert.deepEqual(errors, []);
  } catch (e) { await shot(page, "failed"); if (errors.length) e.message += "\npage: " + errors.join("\n"); throw e; }
  finally { await page.close(); await server.close?.(); }
};
