"use strict";
// Update PCB's Schematics choice and the sheets a board implements (board.sync.scope, Waffle.boardScope),
// in the real dialog: it opens on the board's stored scope and re-reads it for another board; a scope-only
// change can be executed and is one undo step, with its status line; All schematics clears it; a stored scope
// of several sheets is its own choice, selected by default, and executing with it keeps it; boards without a
// stored scope share the sheets.
// Run: node tests/schematic/browser-eco-scope.cjs   (installed Chrome and Playwright Core)
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const {chromium} = require("../support/playwright.cjs");

require("../support/async-suite.cjs")(async () => {
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  try {
    const page = await browser.newPage({viewport: {width: 1500, height: 950}, reducedMotion: "reduce"});
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    page.setDefaultTimeout(10000);
    await page.goto(pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText: "Sensor board"}).waitFor();

    // The demo plus two Cartridge sheets on a second board, updated from both of them (a stored scope of two sheets).
    const ids = await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleECO"]);
      const H = WaffleNavHost, A = Waffle, p = H.project(), [sheet, board] = p.documents, def = p.library.find(d => d.id === "std-r");
      const cart = A.sheet("schematic", "Cartridge"), power = A.sheet("schematic", "Cartridge power"), board2 = A.sheet("pcb", "Cartridge board");
      H.edit(() => {
        p.documents.push(cart, power, board2);
        board2.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
        cart.items.push({...A.instantiate(p, def, [0, 0]), ref: "R90"});
        power.items.push({...A.instantiate(p, def, [0, 0]), ref: "R91"});
        WaffleECO.update(p, {board: board2.id, scope: [cart.id, power.id]});
      }, "Set up");
      H.selectDocument(board.id);
      return {sheet: sheet.id, board: board.id, cart: cart.id, power: power.id, board2: board2.id};
    });
    const stored = id => page.evaluate(id => WaffleNavHost.project().documents.find(d => d.id === id).sync?.scope ?? null, id);
    assert.deepEqual(await stored(ids.board2), [ids.cart, ids.power]);

    const eco = page.locator('[data-tool-surface="eco"]'), source = eco.getByLabel("Schematics", {exact: true}), target = eco.getByLabel("Board", {exact: true});
    const execute = eco.locator(".ui-tool-foot button").last();
    // A comparison has finished when its "Comparing" status is gone.
    const compared = () => page.waitForFunction(() => {
      const s = document.querySelector('[data-tool-surface="eco"] .ui-tool-foot .ui-status-text');
      return s && !/^Comparing/.test(s.textContent);
    });
    const choices = () => source.evaluate(s => [...s.options].map(o => [o.value, o.textContent]));
    // Execute, a second time when the validation shows notes. Returns the status line, or null when the
    // dialog closed to show the board (Preferences › After Update PCB).
    const said = () => page.evaluate(() => document.querySelector('[data-tool-surface="eco"] .ui-tool-foot .ui-status-text')?.textContent ?? null);
    async function run() {
      for (let k = 0; k < 2; k++) {
        await execute.click();
        await page.waitForFunction(() => {
          const s = document.querySelector('[data-tool-surface="eco"] .ui-tool-foot .ui-status-text');
          return !s || /Undo reverts|Read the notes/.test(s.textContent);
        });
        const text = await said();
        if (text == null || /Undo reverts/.test(text)) return text;
      }
      throw Error("Execute did not run: " + await said());
    }
    // Opens Update PCB on a board.
    async function open(id) {
      if (await eco.count()) { await page.evaluate(() => WaffleToolSurface.get("eco").close()); await eco.waitFor({state: "detached"}); }
      await page.evaluate(id => { WaffleNavHost.selectDocument(id); WaffleNavHost.act("eco"); }, id);
      await eco.waitFor(); await compared();
    }

    // 1. The main board has no stored scope: All schematics, no stored-scope choice, nothing to execute.
    await open(ids.board);
    assert.equal(await source.inputValue(), "*", "an unscoped board opens on All schematics");
    assert.ok(!(await choices()).some(([v]) => v === "stored"));
    assert.equal(await execute.isDisabled(), true, "in sync with nothing to store");

    // 2. Another board opens on its stored scope: two sheets are one choice, named by them, selected.
    await target.selectOption(ids.board2); await compared();
    assert.equal(await source.inputValue(), "stored", "the board's stored scope of two sheets is selected");
    assert.deepEqual((await choices()).find(([v]) => v === "stored"), ["stored", "Cartridge, Cartridge power"]);
    assert.equal(await execute.isDisabled(), true, "the stored scope with nothing to change has nothing to execute");
    // Executing with it keeps it: a new part on Cartridge power is added and the scope stays.
    await page.evaluate(id => { const H = WaffleNavHost, p = H.project(), s = p.documents.find(d => d.id === id), def = p.library.find(d => d.id === "std-r");
      H.edit(() => s.items.push({...Waffle.instantiate(p, def, [20, 0]), ref: "R92"}), "Add R92"); }, ids.power);
    await source.selectOption("stored"); await compared();
    assert.equal(await execute.isDisabled(), false);
    await run();
    assert.deepEqual(await stored(ids.board2), [ids.cart, ids.power], "executing with the stored scope keeps it");
    assert.ok(await page.evaluate(id => WaffleNavHost.project().documents.find(d => d.id === id).items.some(i => i.ref === "R92"), ids.board2));

    // 3. Back on the main board: its own (no) scope is re-read. Choosing its sheet is a scope-only change.
    if (!await eco.count()) await open(ids.board2);
    await target.selectOption(ids.board); await compared();
    assert.equal(await source.inputValue(), "*", "switching board re-reads that board's scope");
    await source.selectOption(ids.sheet); await compared();
    assert.equal(await execute.isDisabled(), false, "a new scope can be executed with no change to make");
    assert.match(await run(), /^Sensor board now updates from Analog front end\. Undo reverts the whole ECO\.$/);
    assert.deepEqual(await stored(ids.board), [ids.sheet]);
    // One undo step: undo removes the scope, redo stores it again.
    await page.evaluate(() => WaffleNavHost.act("undo"));
    assert.equal(await stored(ids.board), null, "undo restores the board's scope");
    await page.evaluate(() => WaffleNavHost.act("redo"));
    assert.deepEqual(await stored(ids.board), [ids.sheet], "redo stores it again");

    // 4. All schematics clears the stored scope; the board then implements the sheets no other board claims.
    await source.selectOption("*"); await compared();
    assert.equal(await execute.isDisabled(), false);
    assert.match(await run(), /^Sensor board now updates from Analog front end\. Undo/);
    assert.equal(await stored(ids.board), null, "All schematics clears the stored scope");
    assert.deepEqual(await page.evaluate(id => [...Waffle.boardSheets(WaffleNavHost.project(), WaffleNavHost.project().documents.find(d => d.id === id))], ids.board), [ids.sheet]);
    // A fresh dialog opens on each board's stored scope.
    await open(ids.board2);
    assert.equal(await source.inputValue(), "stored", "the dialog opens on the board's stored scope of two sheets");
    await open(ids.board);
    assert.equal(await source.inputValue(), "*");

    // 5. Neither board keeps a scope: the two populated boards share every sheet (Waffle.boardExpects), so
    //    All schematics on either board has nothing to add, and Sync status agrees.
    await open(ids.board2);
    await source.selectOption("*"); await compared();
    assert.equal(await page.evaluate(() => document.querySelectorAll('[data-tool-surface="eco"] .eco-row').length), 0,
      "All schematics on a board whose scope is cleared lists none of the other board's parts");
    assert.match(await run(), /^Cartridge board now updates from all schematics\. Undo/);
    assert.equal(await stored(ids.board2), null);
    for (const id of [ids.board2, ids.board]) {
      await open(id);
      assert.equal(await execute.isDisabled(), true, "boards without a stored scope share the sheets: nothing to execute on " + id);
    }
    const status = await page.evaluate(async id => { WaffleNavHost.selectDocument(id); const S = await WaffleLazy.need("WaffleSyncStatus"); return (await S.refresh(true)).count; }, ids.board2);
    assert.equal(status, 0, "Sync status shares the sheets too");

    // 6. Swap direction turns the same tool round: a value changed on the board goes back to its schematic part.
    const ref = await page.evaluate(id => {
      const H = WaffleNavHost, board = H.project().documents.find(d => d.id === id), part = board.items.find(i => i.kind === "part" && /^R\d/.test(i.ref));
      H.selectDocument(id); H.edit(() => { part.value = "4k7"; }, "Board value");
      return part.ref;
    }, ids.board);
    await open(ids.board);
    const schematicValue = () => page.evaluate(({ref, id}) => WaffleNavHost.project().documents.find(d => d.id === id).items.find(i => i.ref === ref)?.value, {ref, id: ids.sheet});
    const was = await schematicValue();
    assert.notEqual(was, "4k7");
    await eco.getByRole("button", {name: "Swap direction", exact: true}).click(); await compared();
    await page.getByRole("region", {name: /^Update schematics from PCB/}).waitFor();
    await run();
    assert.equal(await schematicValue(), "4k7", "Update schematics from PCB writes the board's value to the schematic");
    await page.evaluate(() => WaffleNavHost.act("undo"));
    assert.equal(await schematicValue(), was, "one undo takes it back");
    // Swapped back, the tool updates the board again.
    if (!await eco.count()) await open(ids.board);
    else { await eco.getByRole("button", {name: "Swap direction", exact: true}).click(); await compared(); }
    await page.getByRole("region", {name: /^Update PCB from schematics/}).waitFor();
    assert.deepEqual(errors, [], "zero page errors");
    console.log("browser-eco-scope: ok");
  } finally { await browser.close(); }
});
