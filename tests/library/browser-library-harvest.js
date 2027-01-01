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
    const rows = await review.locator("tbody tr").count(), add = button(review, /^Add (\d+ )?components?$/);
    assert.ok(rows > 5);
    assert.ok(await add.isDisabled(), "nothing can be added before a library is chosen");
    await shot(page, "1-open");
    // One status for each row, in words the size of the rest, in a table that fits its dialog and a narrow one as well.
    const look = await review.locator("table").evaluate(table => ({heads: [...table.querySelectorAll("th")].map(th => th.textContent),
      badges: [...table.querySelectorAll("tbody tr")].map(tr => tr.lastChild.querySelectorAll(".ui-badge").length), sizes: [...new Set([...table.querySelectorAll("td")].map(td => getComputedStyle(td).fontSize))].length,
      over: [...function* up(n) { for (; n && n.tagName !== "DIALOG"; n = n.parentElement) yield n; }(table)].some(n => n.scrollWidth > n.clientWidth)}));
    assert.deepEqual([look.heads, new Set(look.badges), look.sizes, look.over], [["", "Component", "Parts", "Value", "Footprint", "Status"], new Set([1]), 1, false]);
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
    const all = review.getByRole("checkbox", {name: "Add all components", exact: true}), mixed = () => all.evaluate(box => box.indeterminate);
    assert.ok(await all.isChecked());
    await all.uncheck(); assert.equal(await review.locator("tbody input:checked").count(), 0);
    await review.getByText("Tick the components to add.", {exact: true}).waitFor(); assert.ok(await add.isDisabled());
    await all.check(); await review.locator("tbody input").first().uncheck(); assert.ok(await mixed());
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
    await review.getByText("1 component was not added.", {exact: true}).waitFor();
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
    await review.getByText("Different", {exact: true}).waitFor();
    assert.match(await review.locator("tbody tr").first().locator("td").last().textContent(), /^Different Released there; goes back to draft, and 1 more$/);
    assert.equal(await review.locator("tbody input:checked").count(), 1, "only the one that is gone is ticked");
    assert.equal(await review.locator("tbody input:disabled").count(), rows - 2);
    await shot(page, "6-changed");
    await page.keyboard.press("Escape");
    await review.waitFor({state: "detached"});

    // A file there that cannot be read is not a missing component. A tick is for the library it was made for.
    await page.evaluate(() => { const [[path, text]] = [...keptFiles].slice(-1); globalThis.whole = [path, text]; keptFiles.set(path, text + ","); });
    await page.evaluate(() => WaffleNavHost.act("library-harvest"));
    await review.getByText("Could not be read", {exact: true}).waitFor();
    assert.equal(await review.locator("tbody tr", {hasText: "Could not be read"}).locator("input:disabled:not(:checked)").count(), 1);
    assert.match(await review.locator("td", {hasText: "Could not be read"}).getAttribute("data-tooltip"), /The library's file components\/\S+\.json cannot be read/);
    await shot(page, "6-unreadable");
    await page.evaluate(() => keptFiles.set(...whole));
    const library = review.getByRole("combobox", {name: "Library", exact: true}), free = review.locator("tbody input:not(:disabled)");
    await library.selectOption({label: "Lab parts"});
    await page.waitForFunction(() => document.querySelectorAll("dialog[open] tbody input:not(:disabled)").length === 1);
    const name = await free.getAttribute("aria-label");
    await free.uncheck(); await free.check();
    await page.evaluate(name => {
      const [path, text] = [...keptFiles].find(([, text]) => name.startsWith("Add " + JSON.parse(text).name + ", "));
      keptFiles.set(path, JSON.stringify({...JSON.parse(text), state: "released", description: "Released by a librarian"}));
    }, name);
    await library.selectOption({label: "My library"});
    const released = review.locator("tbody tr", {has: page.getByRole("checkbox", {name, exact: true})});
    await released.getByText("Different", {exact: true}).waitFor();
    assert.ok(!await released.locator("input").isChecked(), "a tick for one library does not replace a released component of another");
    await shot(page, "6-switched");
    await page.keyboard.press("Escape");
    await review.waitFor({state: "detached"});

    // The whole folder is gone: everything is new, and goes into the folder made again.
    await page.evaluate(() => { keptFiles.clear(); there = false; });
    await page.evaluate(() => WaffleNavHost.act("library-harvest"));
    await button(review, "Add " + rows + " components").click();
    await review.waitFor({state: "detached"});
    assert.deepEqual(await page.evaluate(() => [made, keptFiles.size]), [2, rows]);

    // What a library would refuse says why, and cannot be ticked.
    await page.evaluate(() => {
      keptFiles.clear();
      const L = globalThis.WaffleLibrary; globalThis.allowed = L;
      globalThis.WaffleLibrary = {...L, validateDef: (def, o) => def.name === "PCA9306D" ? {ok: false, errors: ["Pads 1 and 2 overlap."], warnings: []} : L.validateDef(def, o)};
    });
    await page.evaluate(() => WaffleNavHost.act("library-harvest"));
    await button(review, "Add " + (rows - 1) + " components").waitFor();
    const faulty = review.locator("tbody tr", {hasText: "PCA9306D"});
    assert.equal(await faulty.locator("td").last().textContent(), "Cannot be added Pads 1 and 2 overlap"); assert.equal(await faulty.locator("input:disabled:not(:checked)").count(), 1);
    await shot(page, "6-refused");
    await page.evaluate(() => { globalThis.WaffleLibrary = allowed; });
    await page.keyboard.press("Escape"); await review.waitFor({state: "detached"});
    await page.evaluate(() => WaffleNavHost.act("library-harvest"));
    await button(review, "Add " + rows + " components").click();
    await review.waitFor({state: "detached"});

    // Two components of this project have one identity. The library has the second in the first's place, from another
    // project: the first goes beside it. A sheet that was not imported is named.
    const open = async (row = "tbody input:checked") => { await page.evaluate(() => WaffleNavHost.act("library-harvest")); await review.locator(row).first().waitFor(); };
    await page.evaluate(() => {
      const H = WaffleLibraryHarvest, {importedFiles} = WaffleProjectArchiveUI;
      globalThis.WaffleLibraryHarvest = {...H, compare(library, rows, find) { globalThis.harvested = rows; return H.compare(library, rows, find); }};
      globalThis.WaffleProjectArchiveUI = {...WaffleProjectArchiveUI, importedFiles: async (...a) => (await importedFiles(...a)).filter(f => !globalThis.without || !f.name.endsWith(without))};
      globalThis.without = "SchDoc";
    });
    await open("tbody tr");
    await review.getByText("1 file of the project was not imported.").waitFor();
    const absent = review.locator(".ui-notice details"); await absent.locator("summary").click(); await review.getByText("PiDP11IOExpander.SchDoc", {exact: true}).waitFor();
    await review.getByRole("combobox", {name: "Library", exact: true}).selectOption({label: "Lab parts"}); await review.getByText("Reading the library…").waitFor({state: "detached"});
    assert.ok(await absent.evaluate(list => list.open), "the list of files stays open when the library changes");
    await shot(page, "7-missing");
    await page.keyboard.press("Escape"); await review.waitFor({state: "detached"});
    await page.evaluate(() => { without = ""; keptFiles.delete([...keptFiles.keys()][0]); });
    await open();
    const place = await page.evaluate(() => {
      const second = harvested.find(r => r.beside), [id, own] = second.ids, at = id => [...keptFiles].find(([, text]) => JSON.parse(text).id === id);
      const text = JSON.stringify({...JSON.parse(at(own)[1]), id}), [path] = at(id);
      keptFiles.delete(at(own)[0]); keptFiles.set(path, text);
      return {path, text};
    });
    await page.keyboard.press("Escape"); await review.waitFor({state: "detached"});
    await open();
    await button(review, "Add 2 components").click();
    await review.waitFor({state: "detached"});
    assert.equal(await page.evaluate(path => keptFiles.get(path), place.path), place.text, "what was there is as it was");
    assert.equal(await page.evaluate(() => keptFiles.size), rows);

    // My library was made by another window while this one was open: nothing is saved before it is looked at again.
    const kept = await page.evaluate(() => { there = false; const all = [...keptFiles]; globalThis.before = all; keptFiles.clear(); return all.length; });
    await open();
    await page.evaluate(() => { there = true; made++; for (const [path, text] of before) keptFiles.set(path, JSON.stringify({...JSON.parse(text), description: "From another window"})); });
    await button(review, "Add " + rows + " components").click();
    await review.getByText("The library changed since this window opened. Review the components again.", {exact: true}).first().waitFor();
    assert.ok(await page.evaluate(() => [...keptFiles.values()].every(text => text.includes("From another window"))));
    assert.equal(kept, rows);
    assert.equal(await review.locator("tbody input:checked").count(), 0);
    await shot(page, "8-other-window");
    assert.deepEqual(errors, []);
  } catch (e) { await shot(page, "failed"); if (errors.length) e.message += "\npage: " + errors.join("\n"); throw e; }
  finally { await page.close(); await server.close?.(); }
};
