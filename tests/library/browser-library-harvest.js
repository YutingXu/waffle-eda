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
      const kept = globalThis.keptFiles = new Map(); globalThis.made = 0; globalThis.there = false;
      globalThis.WaffleHost = {personalLibraryFolder: async create => { if (create && !there) { made++; there = true; } return there ? {grant: "mine-" + made, name: "My library", root: "/Documents/My library"} : null; },
        libraryFolderList: async () => ({root: "/Documents/My library", entries: [...kept].map(([path, text]) => ({path, size: text.length, mtime: text.length}))}),
        libraryFolderRead: async (grant, paths) => grant !== "mine-" + made ? Promise.reject(Error("This folder is no longer allowed.")) : paths.map(p => ({data: btoa(unescape(encodeURIComponent(kept.get(p))))})),
        libraryFolderWrite: async (grant, path, text) => { if (grant !== "mine-" + made) throw Error("This folder is no longer allowed."); await globalThis.writing; if (!kept.size && !globalThis.refused) { globalThis.refused = 1; throw Error("The disk is full."); } kept.set(path, text); return true; }};
    });
    await page.evaluate(() => WaffleNavHost.act("library-harvest"));
    await review.locator("tbody input:checked").first().waitFor();
    assert.equal(await review.getByRole("combobox", {name: "Library", exact: true}).locator("option:checked").textContent(), "My library");
    assert.equal(await page.evaluate(() => made), 0, "looking makes no folder");
    await button(review, "Add " + rows + " components").click();
    await review.getByText("1 component not added.", {exact: true}).waitFor();
    assert.ok((await review.textContent()).includes("The disk is full."));
    assert.equal(await page.evaluate(() => keptFiles.size), rows - 1);
    await shot(page, "5-refused");
    // While it saves, neither the library nor the ticks can change.
    await page.evaluate(() => { globalThis.writing = new Promise(done => { globalThis.write = done; }); });
    await button(review, "Add 1 component").click();
    await review.getByText(/^Adding components/).first().waitFor();
    assert.ok(await review.getByRole("combobox", {name: "Library", exact: true, disabled: true}).count());
    assert.ok(await review.locator("table").evaluate(table => table.inert));
    await page.evaluate(() => write());
    await review.waitFor({state: "detached"});
    assert.equal(await page.evaluate(() => keptFiles.size), rows);

    // Somebody else changed the folder since: one component released and edited, one gone. Each says so in its own row.
    await page.evaluate(() => {
      const [[path, text], [gone]] = [...keptFiles], def = JSON.parse(text);
      keptFiles.set(path, JSON.stringify({...def, state: "released", description: "Edited by a librarian"})); keptFiles.delete(gone);
    });
    await page.evaluate(() => WaffleNavHost.act("library-harvest"));
    await review.getByText("Different in the library", {exact: true}).waitFor();
    assert.ok((await review.textContent()).includes("Released there, becomes a draft again"));
    assert.equal(await review.locator("tbody input:checked").count(), 1, "only the one that is gone is ticked");
    assert.equal(await review.locator("tbody input:disabled").count(), rows - 2);
    await shot(page, "6-changed");
    await page.keyboard.press("Escape");
    await review.waitFor({state: "detached"});

    // The whole folder is gone: everything is new, and goes into the folder made again.
    await page.evaluate(() => { keptFiles.clear(); there = false; });
    await page.evaluate(() => WaffleNavHost.act("library-harvest"));
    await button(review, "Add " + rows + " components").click();
    await review.waitFor({state: "detached"});
    assert.deepEqual(await page.evaluate(() => [made, keptFiles.size]), [2, rows]);
    assert.deepEqual(errors, []);
  } catch (e) { await shot(page, "failed"); if (errors.length) e.message += "\npage: " + errors.join("\n"); throw e; }
  finally { await page.close(); await server.close?.(); }
};
