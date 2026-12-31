"use strict";
// Reusable layout blocks of a project folder, in Chromium with the folder on disk (browser-folder-host.cjs). A block is
// captured by the app's own command, placed on the board, renamed, changed, and taken away by Undo;
// after each Save the folder opens again with exactly the blocks and the board the editor had, in the dialog too.
// Run: node tests/project/browser-folder-blocks.cjs
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {chromium} = require("../support/playwright.cjs");
const {createStaticServer} = require("../support/browser-app-server.cjs");
const {folderHost} = require("../support/browser-folder-host.cjs");
const repo = path.resolve(__dirname, "../..");

require("../support/async-suite.cjs")(async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "waffle-folder-blocks-")));
  const server = createStaticServer({root: path.join(repo, "app"), decode: true, requireFile: true});
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  const host = folderHost(browser, {url: "http://127.0.0.1:" + server.address().port + "/index.html", drafts: true});
  const dir = path.join(tmp, "Sensor"), manifest = path.join(dir, "Board.waffle"), errors = [], lost = [];
  fs.cpSync(path.join(repo, "mcp/examples/sensor-interface"), dir, {recursive: true});
  host.pick(manifest);
  const dialog = (page, title) => page.locator("dialog[open]").filter({has: page.getByRole("heading", {name: title, exact: true})});
  let s;
  const open = async () => {
    s = await host.session();
    errors.push(s.errors);
    await s.page.evaluate(() => { WafflePower.setMode("always"); WaffleNavHost.act("open"); });
    await s.page.waitForFunction(() => { const f = WaffleNavHost.folderProject?.(); return f && f.hasPresented(f.activeId); }, null, {timeout: 30000});
    await s.page.evaluate(async () => {
      const h = WaffleNavHost;
      await h.selectDocument(h.folderProject().documents().find(d => d.kind === "pcb").id);
    });
    return s.page;
  };
  // The blocks the dialog lists, and what the design has, read whole.
  const listed = async page => {
    await page.evaluate(() => { WaffleNavHost.act("blocks"); });
    const d = dialog(page, "Layout blocks");
    await d.waitFor();
    const names = await d.locator(".ui-row").evaluateAll(rows => rows.map(r => r.innerText.split("\n")[0]));
    await d.getByRole("button", {name: "Close", exact: true}).last().click();
    return names;
  };
  const design = page => page.evaluate(async () => {
    const h = WaffleNavHost;
    await h.requireProjectClosure({purpose: "print"});
    // (nativeId: the row a pin or a pad was read from. The files hold lengths to the nanometre.)
    const plain = (key, value) => key.startsWith("nativeId") ? undefined : typeof value === "number" ? Math.round(value * 1e6) / 1e6 : value;
    return {blocks: JSON.parse(JSON.stringify(h.project().layoutBlocks || [], plain)), board: h.doc().items.map(i => i.id).sort()};
  });
  // Saves, opens the folder in a new window, and holds what opens against what was saved.
  const reopened = async what => {
    const before = await design(s.page);
    assert.equal(await s.page.evaluate(() => WaffleNavHost.saveAll()), true, what + ": Save says it saved");
    assert.equal(await s.page.evaluate(() => WaffleNavHost.isDirty()), false, what);
    await s.close();
    const page = await open(), names = await listed(page), after = await design(page);
    try {
      assert.deepEqual(names, before.blocks.map(b => b.name), what + ": the dialog of the opened folder lists the blocks");
      assert.deepEqual(after, before, what + ": the opened folder has the blocks that were saved");
    } catch (error) { lost.push(error.message.split("\n")[0] + " (" + JSON.stringify(names) + ")"); }
    return page;
  };
  const point = (page, p) => page.evaluate(p => {
    const h = WaffleNavHost, r = h.canvas().getBoundingClientRect(), [x, y] = h.view().worldToScreen(p);
    return [r.left + x, r.top + y];
  }, p);
  const capture = async (page, name, answer) => {
    await page.evaluate(() => { WaffleNavHost.act("blocks"); });
    await dialog(page, "Layout blocks").getByRole("button", {name: "Capture area", exact: true}).click();
    const [a, b] = await page.evaluate(() => {
      const h = WaffleNavHost, [x0, y0, x1, y1] = Waffle.docBounds(h.doc(), h.defs());
      return [[x0 - 1, y0 - 1], [x1 + 1, y1 + 1]];
    });
    await page.evaluate(() => WaffleNavHost.act("fit"));
    for (const p of [a, b]) await page.mouse.click(...await point(page, p));
    const d = dialog(page, "Save layout block");
    await d.waitFor();
    await d.locator("input").fill(name);
    await d.getByRole("button", {name: answer, exact: true}).click();
    await d.waitFor({state: "detached"});
  };
  try {
    let page = await open();
    await capture(page, "Front end", "Save block");
    page = await reopened("a new block");

    await capture(page, "Output stage", "Save and place");
    await dialog(page, "Place Output stage").getByRole("button", {name: "Choose position", exact: true}).click();
    await page.waitForFunction(() => /Click to place/.test(document.getElementById("status").textContent));
    const n = await page.evaluate(() => WaffleNavHost.doc().items.length), at = await page.evaluate(() => { const r = WaffleNavHost.canvas().getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; });
    await page.mouse.move(...at); await page.mouse.click(...at);
    await page.waitForFunction(n => WaffleNavHost.doc().items.length > n, n);
    await page.keyboard.press("Escape");
    page = await reopened("a block that is on the board");

    await design(page);
    await page.evaluate(() => WaffleNavHost.edit(() => { const b = WaffleNavHost.project().layoutBlocks?.[0]; if (b) b.name = "Input stage"; }, "Rename", undefined, [{fields: ["layoutBlocks"]}]));
    page = await reopened("a renamed block");

    await design(page);
    await page.evaluate(() => WaffleNavHost.edit(() => { const b = WaffleNavHost.project().layoutBlocks?.[0]; if (b) b.items = b.items.slice(1); }, "Change", undefined, [{fields: ["layoutBlocks"]}]));
    page = await reopened("a changed block");

    await capture(page, "Taken back", "Save block");
    assert.equal(await page.evaluate(() => WaffleNavHost.saveAll()), true);
    await page.evaluate(() => WaffleNavHost.act("undo"));
    page = await reopened("a saved block taken back by Undo");
    assert.ok(!(await listed(page)).includes("Taken back"));

    assert.deepEqual(lost, []);
    assert.deepEqual(errors.flat(), []);
    console.log("PASS layout blocks of a project folder: new, placed, renamed, changed and taken back, saved and opened again");
  } finally {
    await browser.close(); server.close(); fs.rmSync(tmp, {recursive: true, force: true});
  }
});
