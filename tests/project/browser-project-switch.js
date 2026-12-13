"use strict";
// A project switch that edits nothing still tells the modules (#378): switching workspace tabs and opening a
// clean .waffle folder end with one "change" after their "replace", like every other switch, so what refreshes
// on "change" follows: the revision chip and the Datasheet panel show the project now in front, a Constraint
// Manager open on the board left behind closes, and the tabs know which documents an edit changed, also on a
// project just opened clean. The switch stays a switch: nothing turns unsaved, no Undo step, no autosave.
const assert = require("node:assert/strict"), path = require("node:path"), {pathToFileURL} = require("node:url");
const url = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;

module.exports = async function projectSwitch(browser) {
  const page = await browser.newPage({viewport: {width: 1400, height: 900}, reducedMotion: "reduce"});
  const errors = []; page.on("pageerror", e => errors.push(e.message)); page.setDefaultTimeout(15000);
  try {
    await page.goto(url);
    await page.getByRole("button", {name: "Continue to editor", exact: true}).click();
    await page.evaluate(async () => {
      const H = WaffleNavHost;
      WafflePrefs.set("butter.datasheets", true);
      await WaffleLazy.need(["WaffleRevisions", "WaffleRevisionsUI", "WaffleDatasheetReader", "WaffleConstraints", "WaffleBrowserProject", "WaffleDocTabs"]);
      const project = (name, revision, datasheets) => {
        const p = WaffleParts.example(); p.name = name; p.datasheets = datasheets;
        if (revision) p.revision = {letter: revision, status: "draft"}; else delete p.revision;
        for (const d of p.documents) if (d.kind === "pcb") d.name = name + " board";
        return p;
      };
      await H.replaceProject(project("Alpha", "C", [{id: "ds-alpha", title: "Alpha datasheet", pageCount: 2}]), {copy: true, dirty: false, force: true});
      await H.openProject(project("Beta", null, []), {copy: true, dirty: false, forceNewSlot: true});
      globalThis.__folder = () => {
        const stored = WaffleFormat2Model.fromEditor(project("Folder", "D", []), {});
        const files = new Map(stored.files.map(r => [r.path, WaffleFormat2.serialize(r.file)]));
        for (const r of [...stored.models, ...stored.assets]) files.set(r.path, r.bytes);
        return H.openFiles([{name: stored.manifestPath, folderProject: WaffleBrowserProject.create(stored.manifestPath, files)}]);
      };
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      // Asked autosaves (editor.js scheduleAutosave), from here on.
      const schedule = WaffleAutosave.schedule;
      globalThis.__autosaves = 0; WaffleAutosave.schedule = (...a) => { __autosaves++; return schedule.apply(WaffleAutosave, a); };
      globalThis.__events = []; globalThis.__dirtied = 0;
      for (const t of ["replace", "change"]) H.on(t, () => __events.push(t));
      H.on("dirty", d => { if (d) __dirtied++; });
      await WaffleDatasheetReader.toggle();
    });
    // What the switch shows and what it leaves as it was, read once the debounced views have painted.
    const shown = async (step, name) => {
      assert.equal(await page.evaluate(() => WaffleNavHost.project().name), name, step);
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      return page.evaluate(() => {
        const H = WaffleNavHost, chip = document.querySelector(".revision-chip"), list = document.querySelector(".panel-datasheet");
        const out = {events: __events.splice(0), chip: chip && !chip.hidden ? chip.textContent : null,
          datasheets: [...list.querySelectorAll("[data-id]")].map(r => r.dataset.id),
          dirty: H.isDirty(), dirtied: __dirtied, undo: H.undoSteps().history.length, folder: H.folderProject()?.dirty ?? null};
        __dirtied = 0;
        return out;
      });
    };
    const id = name => page.evaluate(n => WaffleNavHost.projects().find(p => p.name === n).id, name);
    const alpha = await id("Alpha"), beta = await id("Beta");
    const clean = {dirty: false, dirtied: 0, undo: 0, folder: null};
    // The tabs know Beta's saved moment: an edit of its sheet leaves its board unchanged.
    const editedTabs = async step => {
      await page.waitForTimeout(700);
      const modified = await page.evaluate(() => {
        const H = WaffleNavHost, sheet = H.project().documents.find(d => d.kind === "schematic"), board = H.project().documents.find(d => d.kind === "pcb");
        H.edit(() => { sheet.name += " (edited)"; }, "Rename sheet", [{doc: sheet, items: [], fields: ["name"]}]);
        return {sheet: WaffleDocTabs.modified(sheet.id), board: WaffleDocTabs.modified(board.id)};
      });
      assert.deepEqual(modified, {sheet: true, board: false}, step + " only the edited document counts as changed");
      await page.evaluate(async () => {
        WaffleNavHost.act("undo"); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        __events.length = 0; __dirtied = 0; __autosaves = 0;
      });
    };
    await editedTabs("on a project opened clean");

    // A Constraint Manager open on Beta's board closes when Alpha comes to the front.
    await page.evaluate(() => WaffleNavHost.act("constraints"));
    const manager = page.locator("dialog[open]:has(.cm-search)");
    await manager.waitFor();
    await page.evaluate(id => WaffleNavHost.activateProject(id), alpha);
    assert.deepEqual(await shown("tab to Alpha", "Alpha"), {...clean, events: ["replace", "change"], chip: "Rev C · Draft", datasheets: ["ds-alpha"]},
      "a workspace tab switch is announced once and the views show Alpha");
    await manager.waitFor({state: "detached"}).catch(() => assert.fail("the Constraint Manager of Beta's board closes"));
    await page.evaluate(id => WaffleNavHost.activateProject(id), beta);
    // Beta keeps the unsaved state its undone edit left: the switch neither marks nor clears it.
    assert.deepEqual(await shown("tab to Beta", "Beta"), {...clean, dirty: true, events: ["replace", "change"], chip: null, datasheets: []},
      "the views follow back to Beta");
    assert.equal(await page.evaluate(() => __autosaves), 0, "a tab switch asks no autosave");
    await editedTabs("after a tab switch");

    assert.equal(await page.evaluate(() => __folder()), true, "the folder opens");
    assert.deepEqual(await shown("folder open", "Folder"), {...clean, folder: false, events: ["replace", "change"], chip: "Rev D · Draft", datasheets: []},
      "a clean folder open is announced once and leaves the folder saved");
    const folder = await id("Folder");
    await page.evaluate(id => WaffleNavHost.activateProject(id), alpha);
    assert.deepEqual(await shown("folder tab to Alpha", "Alpha"), {...clean, events: ["replace", "change"], chip: "Rev C · Draft", datasheets: ["ds-alpha"]});
    await page.evaluate(id => WaffleNavHost.activateProject(id), folder);
    assert.deepEqual(await shown("tab to the folder", "Folder"), {...clean, folder: false, events: ["replace", "change"], chip: "Rev D · Draft", datasheets: []},
      "a folder's tab comes back saved");
    assert.equal(await page.evaluate(() => __autosaves), 0, "nor does a clean folder open or a tab switch from it");
    assert.deepEqual(errors, []);
    console.log("PASS project switch: workspace tabs and a clean folder open announce one change; revision chip, Datasheet panel, Constraint Manager and tab saved state follow; nothing turns unsaved");
  } finally { await page.close(); }
};

if (require.main === module) (async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ?
    {executablePath: process.env.CHROME} : {channel: "chrome"});
  try { await module.exports(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
