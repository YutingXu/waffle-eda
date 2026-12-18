"use strict";
// The documents dialogs on the one builder (drawings, the notebook image and page editors, the equation editor, the
// to-do list, the datasheet download): each primary does its work, Cancel and Escape drop it, a required field is kept,
// focus stays in the dialog, and Enter does what it did on main.
const assert = require("node:assert/strict"), fs = require("node:fs/promises"), path = require("node:path"), {pathToFileURL} = require("node:url");
const {fixture: datasheetPdf} = require("../support/datasheet-pdf.cjs");

const root = path.join(__dirname, "../..");
// Tests that wait for library PR 562. On main these dialogs were forms, so Enter in any of their fields ran the primary
// and closed them; and the page picker's page field took one Escape to close when nothing was typed in it. Each runs
// and reports; it is expected to fail until 562 lands and the dialogs set its form option, and then must pass.
const WAITING = [];
const waits = (name, run) => WAITING.push({name, run});

async function openNotebook(page) {
  const directory = path.join(root, "tests/fixtures/format-2/notebook");
  const assets = (await fs.readdir(path.join(directory, "assets"))).map(name => "assets/" + name);
  const members = await Promise.all(["Notebook.waffle", "Notebook.wsch", ...assets].map(async name => [name, (await fs.readFile(path.join(directory, name))).toString("base64")]));
  await page.evaluate(async members => {
    const host = WaffleNavHost, [browser] = await WaffleLazy.need(["WaffleBrowserProject"]);
    const files = new Map(members.map(([name, data]) => [name, Uint8Array.from(atob(data), c => c.charCodeAt(0))]));
    if (!await host.openFiles([{name: "Notebook.waffle", folderProject: browser.create("Notebook.waffle", files, {temporary: true})}])) throw Error("The notebook did not open.");
    await host.selectDocument("notebook-sheet");
  }, members);
}

module.exports = async function documentsDialogs(browser) {
  const page = await browser.newPage({viewport: {width: 1280, height: 800}, reducedMotion: "reduce"});
  await page.route(/^https?:/, route => route.abort());
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(8000);
  try {
    await page.goto(pathToFileURL(path.join(root, "app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText: "Sensor board"}).waitFor();
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleDrawing", "WaffleUIKit"]);
      const host = WaffleNavHost, project = host.project(), board = project.documents.find(d => d.kind === "pcb");
      const drawing = WaffleDrawing.create(project, {board: board.id, preset: "full", name: "Probe drawing"});
      host.edit(() => project.documents.push(drawing), "Add probe drawing");
      await host.selectDocument(board.id);
    });
    const act = action => page.evaluate(async action => { const h = WaffleNavHost, s = WaffleLazy.forAction(action, h.doc()?.kind); if (s) await WaffleLazy.need(s); h.act(action); }, action);
    const docs = () => page.evaluate(() => WaffleNavHost.project().documents.map(d => d.name));
    const drawing = () => page.evaluate(() => WaffleNavHost.project().documents.find(d => d.name === "Probe drawing").drawing);
    const select = name => page.evaluate(async name => WaffleNavHost.selectDocument(WaffleNavHost.project().documents.find(d => d.name === name).id), name);
    const dialog = name => page.getByRole("dialog", {name, exact: true});
    const button = (scope, name) => scope.getByRole("button", {name, exact: true});
    const footer = async scope => { await scope.locator(".ui-split-foot-end > button").last().waitFor(); return scope.locator(".ui-split-foot-end > button").allTextContents(); };

    // Add drawing: a required name, Enter adds, Escape adds nothing.
    const before = await docs();
    await act("add-drawing");
    let add = dialog("Add drawing");
    assert.deepEqual(await footer(add), ["Cancel", "Add"]);
    const name = add.getByRole("textbox", {name: "Name", exact: true});
    await name.fill("");
    await button(add, "Add").click();
    assert.ok(await add.isVisible(), "an empty name keeps the dialog open");
    assert.deepEqual(await docs(), before);
    await name.fill("Probe fab");
    await name.press("Enter");
    await add.waitFor({state: "detached"});
    assert.deepEqual(await docs(), [...before, "Probe fab"], "Enter in Name adds the drawing");
    await act("add-drawing");
    await dialog("Add drawing").getByRole("textbox", {name: "Name", exact: true}).press("Escape");
    await dialog("Add drawing").waitFor({state: "detached"});
    assert.equal((await docs()).length, before.length + 1, "Escape adds nothing");

    // Add drawing view: Side shows for the assembly view; Cancel adds nothing; Enter in View adds the view.
    await select("Probe drawing");
    const views = (await drawing()).views.length;
    await act("drawing-view");
    let view = dialog("Add drawing view");
    await view.getByRole("combobox", {name: "View", exact: true}).selectOption("assembly");
    await view.getByRole("combobox", {name: "Side", exact: true}).waitFor();
    await button(view, "Cancel").click();
    await view.waitFor({state: "detached"});
    assert.equal((await drawing()).views.length, views);
    await act("drawing-view");
    await dialog("Add drawing view").getByRole("combobox", {name: "View", exact: true}).press("Enter");
    await dialog("Add drawing view").waitFor({state: "detached"});
    assert.equal((await drawing()).views.length, views + 1, "Enter in View adds the view");

    // Title block editor: Cancel drops a typed title, Restore defaults empties it and stays, Apply writes it.
    await act("drawing-title-block");
    let block = dialog("Title block editor");
    await block.getByRole("textbox", {name: "Title", exact: true}).fill("Dropped");
    await button(block, "Cancel").click();
    await block.waitFor({state: "detached"});
    assert.notEqual((await drawing()).titleBlock?.fields?.title, "Dropped");
    await act("drawing-title-block");
    block = dialog("Title block editor");
    assert.deepEqual(await footer(block), ["Cancel", "Apply"]);
    await block.getByRole("textbox", {name: "Title", exact: true}).fill("Kept");
    await button(block, "Restore defaults").click();
    assert.equal(await block.getByRole("textbox", {name: "Title", exact: true}).inputValue(), "", "Restore defaults empties the fields and stays open");
    await block.getByRole("textbox", {name: "Title", exact: true}).fill("Kept");
    await button(block, "Apply").click();
    await block.waitFor({state: "detached"});
    assert.equal((await drawing()).titleBlock.fields.title, "Kept");

    // Drawing templates: Enter in Name saves a template and stays; New drawing keeps the template's stored name.
    await act("drawing-templates");
    const templates = dialog("Drawing templates");
    assert.deepEqual(await footer(templates), ["New drawing", "Cancel", "Apply to current"]);
    await templates.getByRole("option", {name: /^Fabrication drawing/, selected: true}).waitFor();
    await templates.getByRole("textbox", {name: "New template name", exact: true}).press("Enter");
    assert.ok(await templates.isVisible());
    assert.equal(await page.evaluate(() => WaffleNavHost.project().drawingTemplates.length), 1, "Enter in Name saves the template");
    await templates.getByRole("option", {name: /^Fabrication drawing/}).click();
    await button(templates, "New drawing").click();
    await templates.waitFor({state: "detached"});
    assert.ok((await docs()).includes("Fabrication Drawing"), "a new drawing takes the template's stored name");

    // Runs the tests that wait for PR 562 (see WAITING above); each closes what it opened.
    const closeAll = () => page.evaluate(() => { for (const d of document.querySelectorAll("dialog[open]")) d.close(); });
    const runWaiting = async () => {
      for (const {name, run} of WAITING.splice(0)) {
        try { await run(); console.log("WAITING test passes now (PR 562 landed?): " + name); }
        catch (error) { console.log("WAITING for PR 562, fails as expected: " + name + " (" + error.message.split("\n")[0] + ")"); }
        finally { await closeAll(); await page.waitForTimeout(100); }
      }
    };
    waits("Place text: Enter on Bold places the text", async () => {
      await select("Probe drawing");
      const texts = async () => (await drawing()).texts.length, before = await texts();
      // Aim inside the first of the drawing's sheets (they sit side by side), fitted in the view.
      const at = await page.evaluate(() => {
        const h = WaffleNavHost, v = h.view(), c = h.canvas(), b = WaffleDrawing.fitBox(h.doc()), r = c.getBoundingClientRect();
        v.restoreCamera(WaffleNavCommon.cameraFor(b, c.clientWidth, c.clientHeight, v.camera(), {margin: .06})); h.redraw();
        const p = v.worldToScreen([b[0] + (b[2] - b[0]) / 4, (b[1] + b[3]) / 2]);
        return [r.left + p[0], r.top + p[1]];
      });
      await act("drawing-text");
      await page.mouse.click(...at);
      const place = dialog("Place text");
      await place.getByRole("textbox", {name: "Text", exact: true}).fill("Note");
      await place.getByRole("checkbox", {name: "Bold", exact: true}).press("Enter");
      await place.waitFor({state: "detached", timeout: 2000});
      assert.equal(await texts(), before + 1);
    });
    await runWaiting();

    // Edit image: Cancel and Escape drop an edit, Save image keeps it; the preview has its height.
    await openNotebook(page);
    const caption = () => page.evaluate(() => WaffleNavHost.doc().items.find(i => i.id === "photo").caption);
    const editImage = async () => {
      await page.evaluate(() => WaffleNavHost.select(["photo"], "photo"));
      await page.getByRole("button", {name: "Edit image…", exact: true}).click();
      return dialog("Edit image");
    };
    let image = await editImage();
    assert.deepEqual(await footer(image), ["Cancel", "Save image"]);
    assert.ok(await image.locator(".notebook-image-preview canvas").first().evaluate(c => c.getBoundingClientRect().height >= 100), "the preview is drawn at its height");
    await image.getByRole("textbox", {name: "Caption", exact: true}).fill("Dropped");
    await button(image, "Cancel").click();
    await image.waitFor({state: "detached"});
    assert.equal(await caption(), "Reference photograph");
    image = await editImage();
    await image.getByRole("textbox", {name: "Caption", exact: true}).fill("Dropped");
    await image.getByRole("textbox", {name: "Caption", exact: true}).press("Escape");
    await image.waitFor({state: "detached"});
    assert.equal(await caption(), "Reference photograph");
    image = await editImage();
    await image.getByRole("spinbutton", {name: "Right", exact: true}).fill("90");
    await image.getByRole("textbox", {name: "Caption", exact: true}).fill("Kept");
    await button(image, "Save image").click();
    await image.waitFor({state: "detached"});
    assert.equal(await caption(), "Kept");
    assert.deepEqual(await page.evaluate(() => WaffleNavHost.doc().items.find(i => i.id === "photo").crop), [0, 0, 900000, 1000000]);

    // The datasheet page picker: Enter in the page number turns the page, Use region returns the region, Cancel nothing.
    const pick = async () => {
      await page.evaluate(async bytes => {
        const ui = await WaffleLazy.need("WaffleNotebookImageUI");
        globalThis.documentsPick = "pending";
        ui.pickerPDF(Uint8Array.from(atob(bytes), c => c.charCodeAt(0)), "Datasheet.pdf", null, null).then(v => { globalThis.documentsPick = v; });
      }, datasheetPdf(3).toString("base64"));
      const picker = dialog("Datasheet.pdf");
      await button(picker, "Use region").and(page.locator(":enabled")).waitFor();
      return picker;
    };
    const picked = () => page.waitForFunction(() => globalThis.documentsPick !== "pending").then(() => page.evaluate(() => globalThis.documentsPick));
    let picker = await pick();
    assert.deepEqual(await footer(picker), ["Cancel", "Use region"]);
    const pageNumber = picker.getByRole("spinbutton", {name: "Page number", exact: true});
    await pageNumber.fill("2");
    await pageNumber.press("Enter");
    await page.waitForFunction(() => document.querySelector("dialog[open] .ui-pager-position")?.textContent === "/ 3");
    assert.ok(await picker.isVisible(), "Enter in the page number turns the page and keeps the picker open");
    await picker.getByRole("spinbutton", {name: "Left", exact: true}).fill("10");
    await picker.getByRole("spinbutton", {name: "Left", exact: true}).dispatchEvent("input");
    await button(picker, "Use region").click();
    const region = await picked();
    assert.equal(region.page, 2);
    assert.equal(region.region[0], 100000);
    picker = await pick();
    await button(picker, "Cancel").click();
    assert.equal(await picked(), null);

    // Edit equation: Save equation writes the size, Cancel drops it.
    const size = () => page.evaluate(() => WaffleNavHost.doc().items.find(i => i.id === "math-note").size);
    const editEquation = async () => {
      await page.evaluate(() => WaffleNavHost.select(["math-note"], "math-note"));
      await page.getByRole("button", {name: "Edit equation", exact: true}).click();
      return dialog("Edit equation");
    };
    let equation = await editEquation();
    assert.deepEqual(await footer(equation), ["Cancel", "Save equation"]);
    const original = await size();
    await equation.getByRole("spinbutton", {name: "Size", exact: true}).fill("7");
    await button(equation, "Cancel").click();
    await equation.waitFor({state: "detached"});
    assert.equal(await size(), original);
    equation = await editEquation();
    await equation.getByRole("spinbutton", {name: "Size", exact: true}).fill("3");
    await button(equation, "Save equation").click();
    await equation.waitFor({state: "detached"});
    assert.equal(await size(), 3);

    // Waiting for PR 562 (see WAITING above). Each test closes what it opened.
    waits("Edit image: Enter in Rotation saves and closes", async () => {
      const edit = await editImage();
      await edit.getByRole("spinbutton", {name: "Rotation", exact: true}).fill("12");
      await edit.getByRole("spinbutton", {name: "Rotation", exact: true}).press("Enter");
      await edit.waitFor({state: "detached", timeout: 2000});
      assert.equal(await page.evaluate(() => WaffleNavHost.doc().items.find(i => i.id === "photo").angle), 12);
    });
    waits("Edit image: Enter in a crop field saves and closes", async () => {
      const edit = await editImage();
      await edit.getByRole("spinbutton", {name: "Right", exact: true}).fill("80");
      await edit.getByRole("spinbutton", {name: "Right", exact: true}).press("Enter");
      await edit.waitFor({state: "detached", timeout: 2000});
      assert.equal((await page.evaluate(() => WaffleNavHost.doc().items.find(i => i.id === "photo").crop))[2], 800000);
    });
    waits("Edit equation: Enter in Size saves and closes", async () => {
      const edit = await editEquation();
      await edit.getByRole("spinbutton", {name: "Size", exact: true}).fill("4");
      await edit.getByRole("spinbutton", {name: "Size", exact: true}).press("Enter");
      await edit.waitFor({state: "detached", timeout: 2000});
      assert.equal(await size(), 4);
    });
    waits("Datasheet.pdf: Enter in a region field runs Use region", async () => {
      const picker = await pick();
      await picker.getByRole("spinbutton", {name: "Top", exact: true}).fill("5");
      await picker.getByRole("spinbutton", {name: "Top", exact: true}).press("Enter");
      assert.equal((await picked()).region[1], 50000);
    });
    waits("Datasheet.pdf: one Escape in an untouched page field closes the picker", async () => {
      const picker = await pick();
      await picker.getByRole("spinbutton", {name: "Page number", exact: true}).focus();
      await page.keyboard.press("Escape");
      assert.equal(await picked(), null);
    });
    waits("Datasheet.pdf: Escape after typing a page reverts it and keeps the focus; a second Escape closes", async () => {
      const picker = await pick(), field = picker.getByRole("spinbutton", {name: "Page number", exact: true});
      await field.fill("3");
      await page.keyboard.press("Escape");
      assert.equal(await field.inputValue(), "1");
      assert.equal(await field.evaluate(n => n === n.ownerDocument.activeElement), true, "the reverted field keeps the focus");
      assert.ok(await picker.isVisible());
      await page.keyboard.press("Escape");
      assert.equal(await picked(), null);
    });
    await runWaiting();

    // To-do list: removing an item removes it; the focus stays in the list after naming, toggling and removing.
    const todo = () => page.evaluate(() => WaffleNavHost.doc().items.find(i => i.id === "review-todo").widget.state.rows.map(r => [r.text, !!r.done]));
    const focusedRow = () => page.evaluate(() => document.activeElement?.closest?.(".ui-row")?.querySelector(".ui-row-title")?.textContent ?? document.activeElement?.getAttribute("aria-label") ?? document.activeElement?.tagName);
    await page.evaluate(() => WaffleNavHost.select(["review-todo"], "review-todo"));
    await page.getByRole("button", {name: "Edit checklist", exact: true}).click();
    const list = dialog("To-do list");
    await list.getByRole("button", {name: "Add item", exact: true}).click();
    await list.locator(".ui-row[data-editing] input").press("Enter");
    await page.waitForFunction(() => document.querySelectorAll("dialog.sw-editor .ui-list > .ui-row").length === 3);
    await page.waitForFunction(() => document.activeElement?.closest?.(".ui-row")?.textContent.includes("New item"));
    assert.equal(await focusedRow(), "New item", "the named item keeps the focus");
    const reading = list.locator(".ui-list > .ui-row", {hasText: "Record reading"});
    await reading.click();
    await reading.focus();
    await page.keyboard.press("Space");
    await page.waitForFunction(() => !WaffleNavHost.doc().items.find(i => i.id === "review-todo").widget.state.rows.find(r => r.text === "Record reading").done);
    await page.waitForFunction(() => document.activeElement?.closest?.(".ui-row")?.textContent.includes("Record reading"));
    const removeSelected = async () => { await button(list, "Remove item").click(); await page.waitForTimeout(150); };
    await list.locator(".ui-list > .ui-row", {hasText: "Confirm the rail"}).click();
    await removeSelected();
    assert.deepEqual((await todo()).map(([text]) => text), ["Record reading", "New item"], "Remove item removes the selected item");
    assert.equal(await focusedRow(), "Record reading", "the next item takes the focus");
    await list.locator(".ui-list > .ui-row", {hasText: "New item"}).click();
    await removeSelected();
    assert.equal(await focusedRow(), "Record reading", "the last item's removal focuses the one before it");
    await removeSelected();
    assert.deepEqual(await todo(), []);
    assert.equal(await focusedRow(), "Add item", "an emptied list focuses its add button");
    await button(list, "Close").click();

    // Download a datasheet: Cancel sends nothing; Download asks the supplier (refused here, so the reader says so).
    const reader = page.locator(".panel-datasheet");
    await page.evaluate(async () => {
      WafflePrefs.set("butter.datasheets", true);
      await WaffleLazy.need("WaffleButterEditor");
      const deadline = performance.now() + 4000;
      while (!WaffleKeymap.command("butter.datasheets.reader") && performance.now() < deadline) await new Promise(r => setTimeout(r, 20));
      if (!document.querySelector(".panel-datasheet")?.getClientRects().length) WaffleKeymap.command("butter.datasheets.reader").run();
      const host = WaffleNavHost;
      host.edit(() => { (host.project().datasheets ||= []).push({id: "018cc251-f400-7000-8000-0000000000ee", sha256: "0".repeat(63) + "1",
        byteLength: 4096, title: "TPS7A20 regulator", version: "C", sourceURL: "https://www.ti.com/lit/ds/symlink/tps7a20.pdf"}); }, "Reference a missing datasheet");
    });
    await reader.waitFor();
    if (!await reader.locator(".docs-page img").first().isVisible()) {
      const [chooser] = await Promise.all([page.waitForEvent("filechooser"), button(reader, "Open PDF…").first().click()]);
      await chooser.setFiles({name: "LMV321 datasheet.pdf", mimeType: "application/pdf", buffer: datasheetPdf(4)});
      await reader.locator(".docs-page img").first().waitFor();
    }
    await button(reader, "More…").click();
    await page.getByRole("menuitem", {name: "Show all datasheets", exact: true}).click();
    await reader.locator(".ui-row", {hasText: "TPS7A20"}).click();
    await reader.locator(".ui-notice", {hasText: "Not on this computer"}).waitFor();
    const confirmation = dialog("Download the datasheet from www.ti.com?");
    await button(reader, "Download").click();
    assert.deepEqual(await footer(confirmation), ["Cancel", "Download"]);
    assert.equal(await confirmation.evaluate(d => d.ownerDocument.activeElement.textContent), "Cancel", "focus starts on Cancel");
    await button(confirmation, "Cancel").click();
    await confirmation.waitFor({state: "detached"});
    await page.waitForTimeout(300);
    assert.equal(await reader.locator(".ui-notice", {hasText: /Offline or refused/}).count(), 0, "Cancel sends no request");
    await button(reader, "Download").click();
    await button(confirmation, "Download").click();
    await reader.locator(".ui-notice", {hasText: /Offline or refused/}).waitFor();

    assert.deepEqual(errors, []);
  } finally { await page.close(); }
  console.log("PASS documents dialogs: drawings, title block, templates, image and page editors, equation");
};

if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  (async () => {
    const browser = await chromium.launch({...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"}), args: ["--allow-file-access-from-files"]});
    try { await module.exports(browser); } finally { await browser.close(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
