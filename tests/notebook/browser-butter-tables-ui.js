"use strict";
// Table editor: library faces (toolbar, fields, buttons, status line),
// keyboard entry with Enter and arrows, a formula result, a failing formula marked on its cell with the
// diagnostic in the status line and the authored source kept, table and text history, grouped options, and the touch Edit cell.
const assert = require("node:assert/strict"), path = require("node:path"), {pathToFileURL} = require("node:url");

async function open(browser, touch) {
  const page = await browser.newPage({viewport:{width:1250, height:900}, hasTouch:touch, reducedMotion:"reduce"});
  page.errors = []; page.on("pageerror", e => page.errors.push(e.message)); page.setDefaultTimeout(10000);
  await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
  await page.getByRole("button", {name:/^(Try the demo|Load a demo)$/i}).click();
  await page.locator("#doc-name", {hasText:"Sensor board"}).waitFor();
  await page.evaluate(async () => {
    const h = WaffleNavHost; h.selectDocument(h.project().documents.find(d => d.kind === "schematic").id);
    await WaffleLazy.need("WaffleSheetWidgetEditor"); const i = WaffleSheetWidgets.make("table", [12, 20]);
    h.edit(() => { h.doc().items.push(i); }, "Place table", [i]); await WafflePrefs.set("butter.tables", true); h.select([i.id], i.id);
    await WaffleSheetWidgetEditor.open(i.id, h);
  });
  const upgrade = page.getByRole("button", {name:"Upgrade to full table"});
  if (!touch) {
    // Close the first editor and reopen the same table before the upgrade module arrives.
    const dispatched = await upgrade.evaluate(async button => {
      const lazy = WaffleLazy, h = WaffleNavHost, id = h.selection()[0];
      const editor = await lazy.need("WaffleButterEditor");
      let resume, calls = 0;
      const pending = new Promise(resolve => { resume = resolve; });
      globalThis.WaffleLazy = {...lazy, need:(name, options) => name === "WaffleButterEditor" ? pending : lazy.need(name, options)};
      try {
        globalThis.WaffleButterEditor = {apply:() => { calls++; }};
        button.click();
        button.closest("dialog").close();
        await WaffleSheetWidgetEditor.open(id, h);
        resume(editor);
        await pending;
        return calls;
      } finally { globalThis.WaffleLazy = lazy; globalThis.WaffleButterEditor = editor; }
    });
    assert.equal(dispatched, 0, "a closed editor cannot upgrade the reopened table");
  }
  if (touch) await upgrade.tap(); else await upgrade.click();
  const dialog = page.getByRole("dialog", {name:"Edit table", exact:true});
  await dialog.getByRole("grid").waitFor();
  return {page, dialog};
}

module.exports = async function tablesUI(browser) {
  const {page, dialog} = await open(browser, false);
  try {
    // The builder's banded frame: the cell toolbar in the band, a lone Close in the footer that Enter never presses.
    assert.equal(await dialog.locator(".ui-sheet-toolbar[role=toolbar]").count(), 1);
    const close = dialog.getByRole("button", {name:"Close", exact:true});
    assert.equal(await close.getAttribute("data-variant"), "primary");
    assert.equal(await close.getAttribute("data-ui-default"), "false");
    assert.equal(await close.evaluate(n => !!n.closest(".ui-split-foot")), true);
    assert.equal(await dialog.getByRole("button", {name:"Done", exact:true}).count(), 0);
    assert.equal(await dialog.getByRole("button", {name:"Merge", exact:true}).getAttribute("data-variant"), "quiet");
    assert.ok(await dialog.getByRole("combobox", {name:"Cell type"}).evaluate(n => n.classList.contains("ui-field")));
    assert.equal(await dialog.locator(".ui-dialog-status").evaluate(n => n.classList.contains("ui-status-line") && n.getAttribute("role")), "status");

    // The inspector beside the grid: its sections, with Rows and columns as a menu in the toolbar; add rows there.
    assert.deepEqual(await dialog.locator(".ui-workspace-controls .ui-section-title").allTextContents(), ["Cell", "Borders", "Column and row", "Insert", "Live data"]);
    for (let i = 0; i < 3; i++) {
      await dialog.getByRole("button", {name:"Rows and columns"}).click();
      const add = page.getByRole("menuitem", {name:"Add row", exact:true});
      await add.click();
      await add.waitFor({state:"detached"});
    }
    assert.equal(await dialog.getByRole("grid").getAttribute("aria-rowcount"), "4");
    // Enter in an inspector field keeps the table open; the field applies when it is left.
    const width = dialog.getByRole("spinbutton", {name:"Column width", exact:true});
    await width.fill("20"); await width.press("Enter"); await width.press("Tab");
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().items.find(i => i.widget?.state?.tableVersion === 1).widget.state.columns[0].widthNm), 20e6);
    assert.equal(await dialog.isVisible(), true, "Enter in a field never closes the table");
    await dialog.getByRole("grid").focus();

    // Keyboard entry: Enter commits and moves down.
    const entry = dialog.getByRole("textbox", {name:"Cell contents or formula"});
    const type = async value => { await entry.fill(value); await entry.press("Enter"); };
    const grid = dialog.getByRole("grid");
    await grid.focus();
    for (const v of ["Gain", "Offset", "Total"]) await type(v);
    for (let i = 0; i < 3; i++) await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowRight");
    for (const v of ["12", "0.4", "=B1*2+B2"]) await type(v);
    await dialog.getByRole("gridcell", {name:"24.4", exact:true}).waitFor();

    // A failing formula: the cell is marked, the status line names the problem, the source stays.
    await type("=B4+1");
    const failed = dialog.locator(".table-cell[data-state=error]");
    await failed.waitFor();
    await failed.click();
    await page.waitForFunction(() => /^Formula: Circular/.test(document.querySelector(".table-editor .ui-dialog-status").textContent));
    assert.equal(await dialog.locator(".ui-dialog-status").getAttribute("data-tone"), "danger");
    assert.equal(await entry.inputValue(), "=B4+1");
    await dialog.getByRole("gridcell", {name:"24.4", exact:true}).click();
    await page.waitForFunction(() => document.querySelector(".table-editor .ui-dialog-status").dataset.tone === undefined);

    const columnB = row => grid.locator(`[role=gridcell][aria-colindex="2"][aria-rowindex="${row}"]`);
    const values = async () => Promise.all([1,2,3].map(row => columnB(row).textContent()));
    await columnB(1).click();
    await grid.evaluate(element => {
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "7\n1");
      element.dispatchEvent(new ClipboardEvent("paste", {bubbles:true, cancelable:true, clipboardData}));
    });
    assert.deepEqual(await values(), ["7","1","15"]);
    await grid.press("ControlOrMeta+z");
    assert.deepEqual(await values(), ["12","0.4","24.4"], "range paste undoes in one step with its dependent formula");
    await grid.press("ControlOrMeta+Shift+z");
    assert.deepEqual(await values(), ["7","1","15"]);

    await columnB(2).click({modifiers:["Shift"]});
    await grid.press("ControlOrMeta+d");
    assert.deepEqual(await values(), ["7","7","21"]);
    await page.evaluate(() => WaffleKeymap.setBindings("undo", ["Mod+K U"]));
    await grid.press("ControlOrMeta+z");
    assert.deepEqual(await values(), ["7","7","21"], "the replaced shortcut no longer undoes a table edit");
    await grid.press("ControlOrMeta+k");
    await grid.press("u");
    assert.deepEqual(await values(), ["7","1","15"], "the configured shortcut undoes fill and recalculates");
    await page.evaluate(() => WaffleKeymap.resetCommand("undo"));

    await columnB(1).click();
    await grid.press("F2");
    const revision = await page.evaluate(() => WaffleNavHost.revision());
    await page.keyboard.insertText("draft");
    assert.equal(await entry.inputValue(), "draft");
    await entry.press("ControlOrMeta+z");
    assert.equal(await entry.inputValue(), "7", "the entry retains native text undo");
    await entry.press("ControlOrMeta+Shift+z");
    assert.equal(await entry.inputValue(), "draft", "the entry retains native text redo");
    await entry.press("Escape");

    await page.evaluate(() => { WaffleUI.dialog({title:"Another modal"}); });
    const other = page.getByRole("dialog", {name:"Another modal"});
    await other.getByRole("button", {name:"Close", exact:true}).press("ControlOrMeta+z");
    assert.equal(await page.evaluate(() => WaffleNavHost.revision()), revision, "text and other modal shortcuts leave project history alone");
    await other.getByRole("button", {name:"Close", exact:true}).click();
    assert.deepEqual(await values(), ["7","1","15"]);
    await dialog.getByRole("grid").press("Escape");
    await dialog.waitFor({state:"detached"});
    assert.deepEqual(page.errors, []);
  } finally { await page.close(); }

  // The library paints a 28 px face in a 44 px touch target.
  const touch = await open(browser, true);
  try {
    const edit = touch.dialog.getByRole("button", {name:"Edit cell", exact:true});
    const box = await edit.boundingBox();
    assert.equal(box.height, 28);
    for (const y of [box.y - 7, box.y + box.height + 7]) {
      await touch.dialog.getByRole("grid").focus();
      await touch.page.touchscreen.tap(box.x + box.width / 2, y);
      assert.equal(await touch.page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Cell contents or formula");
    }
    assert.deepEqual(touch.page.errors, []);
  } finally { await touch.page.close(); }
  console.log("PASS table editor: library faces, grouped options, keyboard entry, formulas, table and text history, touch Edit cell");
};

if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  (async () => {
    const browser = await chromium.launch({...(process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"}), args:["--allow-file-access-from-files"]});
    try { await module.exports(browser); } finally { await browser.close(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
