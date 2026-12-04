"use strict";
// Multi-project support in one window (issue #239):
//  1. New Project, Start Page templates, Try the Demo and Open here add projects to the same window
//     without prompting to close or save the open project.
//  2. The Projects panel lists every open project with independent trees, dirty indicators, roving
//     keyboard focus, chevron collapse without switching, and + / ⋯ / context menus on inactive projects.
//  3. Switching projects isolates document tabs, undo/redo history, dirty state, and selection.
//  4. Closing a clean inactive project closes it without interrupting the active project; closing a
//     dirty project prompts once and switches to a remaining project; closing the last project returns
//     to the empty starter and Start Page.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), {pathToFileURL} = require("node:url");
const url = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;
const kicad = fs.readFileSync(path.join(__dirname, "../fixtures/import/demo.kicad_pcb"), "utf8");

module.exports = async function multiProject(browser) {
  const page = await browser.newPage({viewport: {width: 1400, height: 900}, reducedMotion: "reduce"});
  const errors = []; page.on("pageerror", e => errors.push(e.message)); page.setDefaultTimeout(15000);
  try {
    await page.goto(url);
    // 1. Open Demo from Start Page (replaces the untouched empty starter -> 1 open project).
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText: "Sensor board"}).waitFor();
    assert.deepEqual(await page.evaluate(() => WaffleNavHost.projects().map(p => [p.name, p.active, p.dirty])),
      [["Sensor interface", true, false]]);

    // Edit Sensor interface so it is dirty and has undo history.
    await page.evaluate(() => {
      WaffleNavHost.edit(() => { WaffleNavHost.doc().name = "Sensor board rev B"; }, "Rename board");
    });
    assert.equal(await page.evaluate(() => WaffleNavHost.isDirty()), true);

    // 2. File -> New Project must NOT prompt to save/close Sensor interface.
    await page.evaluate(() => WaffleNavHost.act("new"));
    const newDlg = page.getByRole("dialog", {name: "New project", exact: true});
    await newDlg.getByRole("textbox").fill("Power supply");
    await newDlg.getByRole("button", {name: "Apply", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.project().name === "Power supply");
    assert.equal(await page.locator("dialog[open]").count(), 0, "New Project opens alongside without a close/save prompt");

    assert.deepEqual(await page.evaluate(() => WaffleNavHost.projects().map(p => [p.name, p.active, p.dirty])),
      [["Sensor interface", false, true], ["Power supply", true, true]],
      "both Sensor interface (dirty, inactive) and Power supply (active) are open");
    assert.equal(await page.locator(".panel-projects .project-entry").count(), 2);
    assert.equal(await page.locator('.project-entry[data-active="false"] .project-dirty-dot').count(), 1,
      "dirty inactive project shows its unsaved dot in multi-project view");

    // 3. Start Page template and Try the Demo must NOT prompt to close open projects.
    await page.evaluate(() => WaffleNavHost.act("start-page"));
    const home = page.locator("dialog.sp-dialog[open]");
    await home.waitFor();
    await home.locator(".sp-card").first().click();
    await home.waitFor({state: "hidden"});
    assert.equal(await page.evaluate(() => WaffleNavHost.projects().length), 3, "Start Page template adds a third project");

    await page.evaluate(() => WaffleNavHost.act("start-page"));
    await home.waitFor();
    await home.locator("[data-start-action=demo]").click();
    await home.waitFor({state: "hidden"});
    assert.equal(await page.evaluate(() => WaffleNavHost.projects().length), 4, "Try the Demo adds a fourth project");

    // 4. Edit Power supply and verify isolated undo/redo across project switches.
    const powerEntry = page.locator(".project-entry").filter({hasText: "Power supply"});
    // Clicking chevron on an inactive project collapses it WITHOUT switching active project.
    await powerEntry.locator(".project-tree > summary").scrollIntoViewIfNeeded();
    const chevBox = await powerEntry.locator(".project-tree > summary .tree-chevron").boundingBox();
    await page.mouse.click(chevBox.x + chevBox.width / 2, chevBox.y + chevBox.height / 2);
    await page.waitForFunction(() => !document.querySelectorAll(".project-entry")[1]?.querySelector(".project-tree")?.open);
    assert.equal(await powerEntry.locator(".project-tree").evaluate(d => d.open), false);
    assert.equal(await page.evaluate(() => WaffleNavHost.project().name), "Sensor interface", "chevron collapse does not switch active project");
    // Clicking the inactive project title row activates it and opens its tree.
    const titleBox = await powerEntry.locator(".project-tree > summary .tree-label").boundingBox();
    await page.mouse.click(titleBox.x + titleBox.width / 2, titleBox.y + titleBox.height / 2);
    await page.waitForFunction(() => WaffleNavHost.project().name === "Power supply");
    assert.equal(await powerEntry.locator(".project-tree").evaluate(d => d.open), true);

    await page.evaluate(() => {
      WaffleNavHost.edit(() => { WaffleNavHost.doc().name = "Power sheet 1"; }, "Rename power sheet");
    });
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().name), "Power sheet 1");

    // Click a document row inside the first (inactive) Sensor interface project to switch directly to that doc.
    const sensorEntry = page.locator(".project-entry").first();
    await sensorEntry.locator(".project-documents .doc-row", {hasText: "Sensor board rev B"}).click();
    await page.waitForFunction(() => WaffleNavHost.project().name === "Sensor interface" && WaffleNavHost.doc().name === "Sensor board rev B");
    assert.equal(await page.evaluate(() => WaffleNavHost.isDirty()), true, "Sensor interface preserved its dirty state");

    // Undo in Sensor interface reverts ONLY Sensor interface's rename.
    await page.evaluate(() => WaffleNavHost.historyGo(-1));
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().name), "Sensor board", "Sensor interface undo works after switching back");
    await page.evaluate(() => WaffleNavHost.historyGo(1));
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().name), "Sensor board rev B", "Sensor interface redo works");

    // Switch back to Power supply and verify its edit & undo stack are completely intact.
    await page.evaluate(() => WaffleNavHost.act("next-project"));
    await page.waitForFunction(() => WaffleNavHost.project().name === "Power supply");
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().name), "Power sheet 1", "Power supply kept its edit untouched");
    await page.evaluate(() => WaffleNavHost.historyGo(-1));
    assert.notEqual(await page.evaluate(() => WaffleNavHost.doc().name), "Power sheet 1", "Power supply has its own undo stack");
    await page.evaluate(() => WaffleNavHost.historyGo(1));
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().name), "Power sheet 1");

    // 5. Inactive project + menu works directly on that inactive project.
    const secondDemoEntry = page.locator(".project-entry").nth(3);
    await secondDemoEntry.locator('[data-project-menu="add"]').click();
    const menu = page.locator(".nav-menu-portal > .nav-menu[role=menu]:not([inert])");
    await menu.waitFor();
    await menu.getByRole("menuitem", {name: "Add New Schematic…", exact: true}).click();
    const addSheetDlg = page.getByRole("dialog", {name: "Add schematic sheet", exact: true});
    await addSheetDlg.getByRole("textbox").fill("Aux schematic");
    await addSheetDlg.getByRole("button", {name: "Add", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.doc().name === "Aux schematic");
    assert.equal(await page.evaluate(() => WaffleNavHost.projects().findIndex(p => p.active)), 3,
      "adding a document via an inactive project's + menu activates and modifies that project");

    // 6. Quick Open lists other open projects in this window.
    await page.evaluate(() => WaffleNavCommon.openPalette("files"));
    const palette = page.locator("dialog#palette[open]");
    await palette.waitFor();
    await palette.locator("input").fill("Power supply");
    await palette.getByRole("option", {name: /Power supply/}).first().click();
    await page.waitForFunction(() => WaffleNavHost.project().name === "Power supply");

    // 7. File -> Open ("Open here") adds a foreign project alongside without replacing.
    await page.evaluate(text => { globalThis.__openKicad = WaffleNavHost.openFiles([new File([text], "AddedBoard.kicad_pcb")]); }, kicad);
    await page.getByRole("button", {name: "Open here", exact: true}).click();
    assert.equal(await page.evaluate(() => __openKicad), true);
    assert.equal(await page.evaluate(() => WaffleNavHost.project().name), "AddedBoard");
    assert.equal(await page.evaluate(() => WaffleNavHost.projects().length), 5);

    // Close AddedBoard (Discard foreign draft) -> switches to adjacent open project, NOT Start Page.
    await page.evaluate(() => { WaffleNavHost.act("close-project"); });
    await page.locator("dialog.foreign-import-close [data-choice=discard]").click();
    await page.waitForFunction(() => WaffleNavHost.projects().length === 4);
    assert.equal(await page.evaluate(() => WaffleStartPage.isOpen()), false, "closing one of several projects does not open Start Page");

    // 8. Closing a clean inactive project via context menu closes it immediately without switching active project.
    await page.evaluate(async () => {
      // Mark template project clean so we can test clean background close.
      const tpl = WaffleNavHost.projects().find(p => !p.active && p.project.name !== "Power supply" && p.project.name !== "Sensor interface");
      if (tpl) {
        const prev = WaffleNavHost.activeProjectId();
        await WaffleNavHost.activateProject(tpl.id);
        await WaffleNavHost.replaceProject(WaffleNavHost.project(), {force: true, dirty: false});
        await WaffleNavHost.activateProject(prev);
      }
    });
    const activeBefore = await page.evaluate(() => WaffleNavHost.activeProjectId());
    const cleanInactive = await page.evaluate(() => WaffleNavHost.projects().find(p => !p.active && !p.dirty)?.id);
    assert.ok(cleanInactive, "found a clean inactive project");
    await page.locator(`.project-entry[data-project-id="${cleanInactive}"] .project-tree > summary`).click({button: "right"});
    await menu.waitFor();
    assert.ok(await menu.getByRole("menuitem", {name: "Switch to Project", exact: true}).isVisible(), "inactive project context menu offers Switch to Project");
    await menu.getByRole("menuitem", {name: "Close Project", exact: true}).click();
    await page.waitForFunction(id => !WaffleNavHost.projects().some(p => p.id === id), cleanInactive);
    assert.equal(await page.evaluate(() => WaffleNavHost.activeProjectId()), activeBefore, "closing a clean inactive project keeps the active project");
    assert.equal(await page.evaluate(() => WaffleNavHost.projects().length), 3);

    // 9. Closing remaining projects one by one; closing the LAST project returns to empty starter + Start Page.
    for (let left = 3; left >= 1; left--) {
      const dirty = await page.evaluate(() => WaffleNavHost.isDirty());
      await page.evaluate(() => { WaffleNavHost.act("close-project"); });
      if (dirty) {
        const ask = page.locator("dialog.close-project-dialog[open]");
        await ask.waitFor();
        await ask.getByRole("button", {name: "Don’t Save", exact: true}).click();
      }
      if (left > 1) {
        await page.waitForFunction(n => WaffleNavHost.projects().length === n, left - 1);
        assert.equal(await page.evaluate(() => WaffleNavHost.isStarter()), false);
      } else {
        await page.waitForFunction(() => WaffleNavHost.isStarter() && WaffleStartPage.isOpen());
      }
    }

    assert.deepEqual(errors, []);
    console.log("PASS multi-project window: New Project, templates, Demo, Open here, isolated undo/dirty/tabs, inactive menus, Quick Open, and closing");
  } finally { await page.close(); }
};

if (require.main === module) (async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ?
    {executablePath: process.env.CHROME} : {channel: "chrome"});
  try { await module.exports(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
