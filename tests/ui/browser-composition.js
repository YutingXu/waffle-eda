"use strict";
// Input methods (app/shell/ui/host-documents.js): while one composes in a text field, Enter, Escape, Tab and the arrows
// are its own. Nothing of the app hears them, so none commits, closes, moves or runs anything, and the default stays,
// so the input method works on. One field of each kind, in the main window and in a tool's own window, with both
// orders of events: the key inside the composition (isComposing), and the key that ended it (WebKit: keyCode 229 after
// the text is in). Afterwards the same keys, pressed plainly, reach the app again.
// The composition is the browser's own; the keys are dispatched, so whatever they change the app changed.
// Run: node tests/integration-browser.cjs --step browser-composition
const assert = require("node:assert/strict"), path = require("node:path"), {pathToFileURL} = require("node:url");
const APP = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;
const KEYS = ["Enter", "Escape", "Tab", "ArrowDown"], TEXT = "にほ";

const act = (page, id) => page.evaluate(id => { WaffleNavHost.act(id); }, id);
// name: opens the field on the page and gives its locator (of the page that shows it).
const FIELDS = {
  "Properties": async page => {
    await page.evaluate(() => { const h = WaffleNavHost, i = h.doc().items.find(i => i.kind === "part"); h.select([i.id], i.id); });
    return page.locator('#inspector [aria-label="Designator"]');
  },
  "quick search": async page => { await act(page, "search"); return page.locator('dialog[open] [role="combobox"]'); },
  "a dialog's field": async page => { await act(page, "rename-document"); return page.locator("dialog[open] input"); },
  "a tool's field": async page => { await act(page, "find-replace"); return page.locator('[data-tool-surface="find-replace"] input'); },
  "the BOM's search": async page => { await act(page, "bom"); return page.locator("dialog.bom-dialog[open] input[type=search]"); },
  "a sheet cell": async page => {
    await act(page, "bom");
    const column = await page.locator('dialog.bom-dialog[open] th[data-key="comment"]').evaluate(th => th.cellIndex - 1);
    await page.locator('dialog.bom-dialog[open] tr.bom-line [data-c="' + column + '"]').first().click();
    await page.keyboard.press("F2");
    return page.locator("dialog.bom-dialog[open] .bom-editor");
  },
  "a name edited in place": async page => {
    await act(page, "stackup");
    await page.locator("td.stk-editable").first().click();
    return page.locator('.stk-inline-edit[aria-label="Layer name"]');
  },
  "a tool in its own window": async page => {
    await act(page, "find-replace");
    const [own] = await Promise.all([page.waitForEvent("popup"), page.getByRole("button", {name:/^Pop out .+ to window$/}).click()]);
    return own.locator('[data-tool-surface="find-replace"] input');
  },
};

// Everything a stray key could change: the text, the focus, what is open, the design.
const look = page => page.evaluate(() => {
  const a = document.activeElement, main = globalThis.opener?.WaffleNavHost ? globalThis.opener : globalThis, h = main.WaffleNavHost;
  return {field:a?.getAttribute("aria-label") || a?.id || a?.tagName, value:a?.value, open:main.document.querySelectorAll("dialog[open], [data-tool-surface]").length, tool:h.tool(),
    selection:h.selection().join(), undo:h.undoSteps().history.length, message:main.document.querySelector("#status")?.textContent, own:!globalThis.closed};
});
const press = (page, key, init) => page.evaluate(([key, init]) => {
  const e = new KeyboardEvent("keydown", {key, code:key, bubbles:true, cancelable:true, composed:true, ...init});
  document.activeElement.dispatchEvent(e);
  return e.defaultPrevented;
}, [key, init]);
const settle = page => page.evaluate(() => new Promise(r => setTimeout(r, 60)));

async function composition(browser) {
  const errors = [], wrong = [], done = [];
  for (const [name, open] of Object.entries(FIELDS)) {
    // (Storage of its own: what the last page kept for recovery would open in place of the Start page.)
    const context = await browser.newContext({viewport:{width:1400, height:900}, reducedMotion:"reduce"});
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      page.on("pageerror", e => errors.push(name + ": " + e.message));
      await page.goto(APP);
      await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
      await page.waitForFunction(() => WaffleNavHost.doc()?.items.length && !document.querySelector("dialog.sp-dialog[open]"));
      await page.evaluate(() => WaffleNavHost.selectDocument(WaffleNavHost.project().documents.find(d => d.kind === "schematic").id));
      const field = (await open(page)).first();
      await field.click();
      const own = field.page(), cdp = await context.newCDPSession(own), compose = text => cdp.send("Input.imeSetComposition", {text, selectionStart:text.length, selectionEnd:text.length});
      for (const [order, init] of [["within the composition", {isComposing:true, keyCode:229}], ["as it ends", {keyCode:229}]]) {
        await compose(TEXT);
        if (!init.isComposing) await cdp.send("Input.insertText", {text:TEXT});
        await settle(own);
        const before = await look(own);
        assert.ok(before.value?.includes(TEXT), name + ": the text is in the field");
        for (const key of KEYS) {
          const taken = await press(own, key, init);
          await settle(own);
          const after = await look(own), changed = Object.keys(before).filter(k => after[k] !== before[k]);
          if (taken || changed.length) wrong.push(name + ", " + key + " " + order + ": " + (changed.map(k => k + " " + before[k] + " → " + after[k]).join(", ") || "its default is taken"));
          if (changed.length) break;
        }
        if (wrong.some(w => w.startsWith(name))) break;
        if (init.isComposing) await cdp.send("Input.insertText", {text:TEXT});
      }
      if (!wrong.some(w => w.startsWith(name))) {
        const before = await look(own), taken = await press(own, "Enter", {}) || await press(own, "Escape", {});
        await settle(page);
        assert.ok(taken || own.isClosed() || JSON.stringify(await look(own)) !== JSON.stringify(before), name + ": pressed plainly, the keys reach the app");
      }
      done.push(name);
    } finally { await context.close(); }
  }
  assert.deepEqual(wrong, [], "keys of an input method reach nothing of the app");
  assert.deepEqual(errors, []);
  console.log("PASS keys of an input method stay in the field: " + done.join(", "));
}

module.exports = composition;
if (require.main === module)
  require("../support/standalone-chromium.cjs")({headless:true, ...(process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"})}, composition, error => { console.error(error); process.exitCode = 1; });
