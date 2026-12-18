"use strict";
// The documents dialogs on the one builder (drawings, the notebook image and page editors, the equation editor): each
// primary does its work, Cancel and Escape drop it, a required field is kept, and Enter does what it did on main.
const assert = require("node:assert/strict"), fs = require("node:fs/promises"), path = require("node:path"), {pathToFileURL} = require("node:url");
const {fixture: datasheetPdf} = require("../support/datasheet-pdf.cjs");

const root = path.join(__dirname, "../..");
// Waiting for the builder's form option (library PR 562): on main these dialogs were forms, so Enter in a number field
// applied and closed them. Listed, not asserted, until the option lands and the dialogs set it.
const WAITING = ["Edit equation: Enter in Size saves the equation"];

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
    assert.deepEqual(errors, []);
    for (const item of WAITING) console.log("WAITING " + item);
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
