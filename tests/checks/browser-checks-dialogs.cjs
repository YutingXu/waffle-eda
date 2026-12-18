"use strict";
// The checks dialogs through the real app (one builder, one language): what each one's actions do to the design and
// what Enter, Escape and the first focus do.
//   - Suggested fixes: the rows preview, Enter or a click applies the chosen fix as one edit, Escape applies nothing.
//   - Waive violation and DRC waivers: Waive stores the note, Cancel nothing; a row's Remove removes that waiver and
//     keeps the dialog open; Remove all removes every one; Enter on a row removes nothing.
//   - Testpoint manager: Enter in the filter assigns nothing; Auto-assign assigns; Close closes.
//   - Design rule sets: + names a set in place (Escape drops it, Enter creates it); Enter in the filter keeps the dialog.
//   - Project options: Save stores a changed check, Cancel drops it; Restore defaults is off while nothing is overridden.
//   - Rules and constraints: Apply stores and stays open, Save stores and closes, the tab's × asks when there are
//     unsaved changes and Don't save drops them.
// Run: node tests/checks/browser-checks-dialogs.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

async function openDemo(browser) {
  const page = await browser.newPage({viewport: {width: 1280, height: 800}});
  page.setDefaultTimeout(9000);
  page.errors = [];
  page.on("pageerror", e => page.errors.push(e.message));
  await page.goto(pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href);
  await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
  await page.waitForFunction(() => globalThis.WaffleNavHost?.doc().kind === "pcb");
  await page.evaluate(() => WaffleLazy.need("WaffleUIKit"));
  return page;
}
// A 0.025 mm track on the demo board and its Width violation (window.__v).
const narrowTrack = page => page.evaluate(async () => {
  const [rules] = await WaffleLazy.need(["WaffleRules", "WaffleDRCFixes", "WaffleDRCMarkers", "WaffleDRCWaivers", "WaffleDRCView"]), h = WaffleNavHost;
  const doc = h.doc(), id = "qa-width";
  h.edit(() => doc.items.push({id, kind: "track", layer: "Top", net: "QA WIDTH", width: .025, points: [[4, 2], [8, 2]]}), "Add narrow test trace");
  const result = rules.drc(doc, h.defs(), rules.effective(doc, h.project()), {types: ["width"], limit: 100});
  window.__v = result.violations.find(v => v.id === id || v.otherId === id);
  if (!window.__v) throw Error("No width violation on the narrow track");
});
const width = page => page.evaluate(() => WaffleNavHost.doc().items.find(i => i.id === "qa-width").width);
const waivers = page => page.evaluate(() => (WaffleNavHost.doc().drcWaivers || []).map(w => w.note));
const focused = (page, locator) => locator.evaluate(n => n === n.ownerDocument.activeElement);

async function fixes(browser) {
  const page = await openDemo(browser);
  try {
    await narrowTrack(page);
    const pop = page.getByRole("dialog", {name: "Suggested fixes"});
    const offer = () => page.evaluate(() => WaffleDRCFixes.offer(WaffleNavHost, window.__v, {x: 400, y: 300}));
    // Escape closes the popover and applies nothing.
    await offer();
    await pop.waitFor();
    assert.equal(await pop.locator(".ui-popover-head .ui-section-title").textContent(), "Width", "the rule is named once");
    assert.match(await pop.locator(".ui-status-line[data-tone=danger]").textContent(), /0\.025 mm/, "the measurement, a space before its unit");
    const first = pop.locator(".ui-row").first();
    assert.ok(await focused(page, first), "focus starts on the first fix");
    assert.equal(await first.getAttribute("aria-selected"), "true", "the previewed fix is the selected row");
    assert.match(await first.locator(".ui-row-meta").textContent(), /Clears|Adds \d+|Still fails/);
    await page.keyboard.press("Escape");
    await pop.waitFor({state: "detached"});
    assert.equal(await width(page), .025, "Escape applies nothing");
    // Enter on the focused row applies that fix as one edit.
    await offer();
    await pop.locator(".ui-row").first().waitFor();
    await page.keyboard.press("Enter");
    await pop.waitFor({state: "detached"});
    assert.ok(await width(page) > .025, "Enter applies the chosen fix");
    assert.deepEqual(page.errors, []);
    console.log("PASS suggested fixes: one title, the measurement, rows with verdicts, Escape and Enter");
  } finally { await page.close(); }
}

async function waiving(browser) {
  const page = await openDemo(browser);
  try {
    await narrowTrack(page);
    const waive = page.getByRole("dialog", {name: "Waive violation"});
    const open = async () => { await page.evaluate(() => { WaffleDRCWaivers.waiveDialog(WaffleNavHost, window.__v); }); await waive.waitFor(); };
    await open();
    const note = waive.getByRole("textbox", {name: "Note"});
    assert.ok(await focused(page, note), "focus starts on the note");
    assert.equal(await note.getAttribute("placeholder"), "Optional");
    await note.fill("checked with the fab");
    await waive.getByRole("button", {name: "Cancel", exact: true}).click();
    await waive.waitFor({state: "detached"});
    assert.deepEqual(await waivers(page), [], "Cancel stores nothing");
    await open();
    await waive.getByRole("textbox", {name: "Note"}).fill("checked with the fab");
    await waive.getByRole("button", {name: "Waive", exact: true}).click();
    await waive.waitFor({state: "detached"});
    assert.deepEqual(await waivers(page), ["checked with the fab"], "Waive stores the waiver with its note");

    // DRC waivers: focus in the list, Enter there removes nothing; a row's Remove removes it and the dialog stays.
    const list = page.getByRole("dialog", {name: "DRC waivers"});
    const manage = async () => { await page.evaluate(() => { WaffleDRCWaivers.manage(WaffleNavHost); }); await list.waitFor(); };
    await manage();
    const row = list.getByRole("option").first();
    assert.ok(await focused(page, row), "focus starts on the first waiver");
    await page.keyboard.press("Enter");
    assert.equal((await waivers(page)).length, 1, "Enter on a row removes nothing");
    assert.match(await list.locator(".ui-dialog-status").textContent(), /^1 waiver/);
    await row.getByRole("button", {name: "Remove", exact: true}).click();
    assert.deepEqual(await waivers(page), [], "a row's Remove removes its waiver");
    await list.getByText("No violations are waived on this board").waitFor();
    assert.ok(await list.isVisible(), "the dialog stays open");
    await page.keyboard.press("Escape");
    await list.waitFor({state: "detached"});
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await manage();
    await list.getByRole("button", {name: "Remove all", exact: true}).click();
    await list.waitFor({state: "detached"});
    assert.deepEqual(await waivers(page), [], "Remove all removes every waiver");
    assert.deepEqual(page.errors, []);
    console.log("PASS waivers: Waive and Cancel, Enter on a row, Remove, Remove all");
  } finally { await page.close(); }
}

async function testpoints(browser) {
  const page = await openDemo(browser);
  try {
    const tpm = page.getByRole("dialog", {name: "Testpoint manager"});
    await page.evaluate(async () => { await WaffleLazy.need("WaffleTestpointManager"); WaffleNavHost.act("testpoint-manager"); });
    await tpm.waitFor();
    const filter = tpm.getByRole("searchbox", {name: "Filter nets"});
    assert.ok(await focused(page, filter), "focus starts on the filter");
    const before = await page.evaluate(() => JSON.stringify(WaffleNavHost.doc().items));
    await page.keyboard.press("Enter");
    assert.equal(await page.evaluate(() => JSON.stringify(WaffleNavHost.doc().items)), before, "Enter in the filter assigns nothing");
    assert.ok(await tpm.isVisible());
    const summary = tpm.locator(".ui-dialog-status");
    assert.match(await summary.textContent(), /^0 of \d+ nets covered \(0 %\)/);
    await tpm.getByRole("button", {name: "Auto-assign", exact: true}).click();
    assert.match(await summary.textContent(), /^Assigned [1-9]\d* fabrication testpoint/, "Auto-assign assigns testpoints");
    assert.notEqual(await page.evaluate(() => JSON.stringify(WaffleNavHost.doc().items)), before);
    // Export CSV… writes the testpoints as main does: its header, then one line per assigned testpoint.
    await page.evaluate(() => { window.__exports = []; WaffleIO.exportFile = async (name, text) => { window.__exports.push({name, text}); return true; }; });
    await tpm.getByRole("button", {name: "Export CSV…", exact: true}).click();
    await page.waitForFunction(() => window.__exports.length === 1);
    const csv = await page.evaluate(() => window.__exports[0]);
    assert.match(csv.name, /-testpoints\.csv$/);
    const lines = csv.text.split("\r\n");
    assert.equal(lines[0], "Net,Type,Object,Side,X (mm),Y (mm),Diameter (mm),Drill (mm)", "the CSV header");
    assert.ok(lines.length > 2 && lines.slice(1, -1).every(l => /^[^,]+,(Fabrication|Assembly),/.test(l)), "one comma-separated line per testpoint");
    await tpm.getByRole("button", {name: "Clear all", exact: true}).click();
    assert.match(await summary.textContent(), /^Cleared [1-9]\d* testpoint assignment/, "Clear all clears them");
    assert.equal(await page.evaluate(() => JSON.stringify(WaffleNavHost.doc().items)), before, "and the board is as it was");
    await tpm.getByRole("button", {name: "Close", exact: true}).click();
    await tpm.waitFor({state: "detached"});
    assert.deepEqual(page.errors, []);
    console.log("PASS testpoint manager: Enter in the filter, Auto-assign, Clear all, Close");
  } finally { await page.close(); }
}

async function ruleSets(browser) {
  const page = await openDemo(browser);
  try {
    const sets = page.getByRole("dialog", {name: "Design rule sets"});
    const names = () => page.evaluate(() => (WaffleRules.effective(WaffleNavHost.doc(), WaffleNavHost.project()).ruleSets || []).map(s => s.name));
    await page.evaluate(async () => { await WaffleLazy.need("WaffleRuleSets"); WaffleNavHost.act("rule-sets"); });
    await sets.waitFor();
    // Enter in the filter keeps the dialog open.
    await sets.getByRole("searchbox", {name: "Filter rules"}).focus();
    await page.keyboard.press("Enter");
    assert.ok(await sets.isVisible(), "Enter in the filter keeps the dialog");
    // + names a new set in place: Escape drops it, Enter creates it.
    const add = sets.getByRole("button", {name: "New rule set", exact: true});
    await add.click();
    await sets.getByRole("textbox", {name: "Rule set name"}).waitFor();
    await page.keyboard.press("Escape");
    assert.ok(await sets.isVisible(), "Escape ends the naming, not the dialog");
    assert.ok(await focused(page, add), "a dropped name gives the focus back to +");
    assert.deepEqual((await names()).filter(n => n === "Bench"), []);
    await add.click();
    await sets.getByRole("textbox", {name: "Rule set name"}).fill("Bench");
    await page.keyboard.press("Enter");
    await sets.getByRole("option", {name: /Bench/, selected: true}).waitFor();
    assert.ok((await names()).includes("Bench"), "Enter creates the set");
    assert.equal(await sets.locator(".ui-split-meta").textContent(), "Active: Board rules");
    await sets.getByRole("button", {name: "Close", exact: true}).click();
    await sets.waitFor({state: "detached"});
    assert.deepEqual(page.errors, []);
    console.log("PASS rule sets: Enter in the filter, + named in place, Escape and Enter");
  } finally { await page.close(); }
}

async function projectOptions(browser) {
  const page = await openDemo(browser);
  try {
    const opts = page.getByRole("dialog", {name: /^Project options · /});
    const level = () => page.evaluate(() => WaffleERC.settings(WaffleNavHost.project()).checks.duplicateDesignators ?? null);
    const open = async () => { await page.evaluate(async () => { await WaffleLazy.need("WaffleERC"); WaffleNavHost.act("erc"); }); await opts.waitFor(); };
    await open();
    const restore = opts.getByRole("button", {name: "Restore defaults", exact: true});
    assert.ok(await restore.isDisabled(), "Restore defaults is off while nothing is overridden");
    const before = await level();
    const group = opts.locator(".ui-settings-row").first();
    await group.locator(".ui-segment").filter({hasText: "Fatal"}).click();
    assert.ok(!await restore.isDisabled(), "an override turns Restore defaults on");
    await opts.getByRole("button", {name: "Cancel", exact: true}).click();
    await opts.waitFor({state: "detached"});
    assert.equal(await level(), before, "Cancel drops the change");
    await open();
    await opts.locator(".ui-settings-row").first().locator(".ui-segment").filter({hasText: "Fatal"}).click();
    await opts.getByRole("button", {name: "Save", exact: true}).click();
    await opts.waitFor({state: "detached"});
    assert.notEqual(await page.evaluate(() => JSON.stringify(WaffleERC.settings(WaffleNavHost.project()).checks)),
      await page.evaluate(() => JSON.stringify(WaffleERC.defaults().checks)), "Save stores the changed check");
    assert.deepEqual(page.errors, []);
    console.log("PASS project options: Restore defaults, Cancel and Save");
  } finally { await page.close(); }
}

async function rulesEditor(browser) {
  const page = await openDemo(browser);
  try {
    const rules = page.getByRole("dialog", {name: "Rules and constraints"});
    const stored = () => page.evaluate(() => JSON.stringify(WaffleNavHost.project().rules));
    const open = async () => { await page.evaluate(async () => { await WaffleLazy.need(WaffleLazy.forAction("rules", "pcb") || []); WaffleNavHost.act("rules"); }); await rules.waitFor(); };
    const untick = () => rules.locator("table.rules-table input[type=checkbox]").first().click();
    await open();
    assert.match(await rules.locator(".rules-footer .ui-status-text").textContent(), /^\d+ rules$/, "the footer counts the rules");
    const base = await stored();
    await untick();
    await rules.getByRole("button", {name: "Apply", exact: true}).click();
    await rules.locator(".rules-footer .ui-status-text", {hasText: "Rules applied."}).waitFor();
    assert.ok(await rules.isVisible(), "Apply keeps the editor open");
    const applied = await stored();
    assert.notEqual(applied, base, "Apply stores the rules");
    // The tab's × on unsaved changes asks; Cancel keeps the tab, Don't save drops the changes.
    await untick();
    await page.evaluate(() => { const t = document.querySelector('#document-tabs .view-tab[data-view="rules"]'); t.dispatchEvent(new MouseEvent("auxclick", {button: 1, bubbles: true})); });
    const ask = page.locator("dialog.doc-tabs-dialog[open]");
    await ask.waitFor();
    assert.match(await ask.locator("h2").textContent(), /Rules and constraints/);
    await ask.getByRole("button", {name: "Cancel", exact: true}).click();
    await ask.waitFor({state: "detached"});
    assert.ok(await rules.isVisible(), "Cancel keeps the editor");
    await page.evaluate(() => { const t = document.querySelector('#document-tabs .view-tab[data-view="rules"]'); t.dispatchEvent(new MouseEvent("auxclick", {button: 1, bubbles: true})); });
    await ask.getByRole("button", {name: "Don’t save", exact: true}).click();
    await rules.waitFor({state: "detached"});
    assert.equal(await stored(), applied, "Don't save drops the unsaved change");
    // Save stores and closes.
    await open();
    await untick();
    await rules.getByRole("button", {name: "Save", exact: true}).click();
    await rules.waitFor({state: "detached"});
    assert.notEqual(await stored(), applied, "Save stores the rules");
    assert.deepEqual(page.errors, []);
    console.log("PASS rules and constraints: Apply, the tab's question (Cancel, Don't save), Save");
  } finally { await page.close(); }
}

// Edit calculation (the saved notebook's rail-calc): an empty assertion's error goes under its field and nothing is
// saved; its trash removes it and the focus stays in the dialog; Save calculation stores the display unit.
async function calculation(browser) {
  const page = await openDemo(browser);
  try {
    const fs = require("node:fs"), dir = path.join(__dirname, "../fixtures/format-2/notebook");
    const members = ["Notebook.waffle", "Notebook.wsch", ...fs.readdirSync(path.join(dir, "assets")).map(n => "assets/" + n)]
      .map(n => [n, fs.readFileSync(path.join(dir, n)).toString("base64")]);
    await page.evaluate(async members => {
      const [browserProject] = await WaffleLazy.need(["WaffleBrowserProject"]), host = WaffleNavHost;
      const files = new Map(members.map(([n, d]) => [n, Uint8Array.from(atob(d), c => c.charCodeAt(0))]));
      if (!await host.openFiles([{name: "Notebook.waffle", folderProject: browserProject.create("Notebook.waffle", files, {temporary: false})}])) throw Error("notebook");
      await host.selectDocument("notebook-sheet");
      host.select(["rail-calc"], "rail-calc");
    }, members);
    const record = () => page.evaluate(() => JSON.stringify(WaffleNavHost.doc().items.find(i => i.id === "rail-calc").calculation));
    const before = await record();
    await page.getByRole("button", {name: "Edit calculation", exact: true}).click();
    const dlg = page.getByRole("dialog", {name: "Edit calculation", exact: true});
    await dlg.waitFor();
    assert.ok(await focused(page, dlg.getByRole("textbox", {name: "Expression"})), "focus starts on the expression");
    const count = await dlg.getByRole("textbox", {name: "Assertion"}).count();
    await dlg.getByRole("button", {name: "Add assertion", exact: true}).click();
    const fresh = dlg.getByRole("textbox", {name: "Assertion"}).nth(count);
    assert.ok(await focused(page, fresh), "Add assertion focuses the new field");
    await dlg.getByRole("button", {name: "Save calculation", exact: true}).click();
    await dlg.locator(".ui-prop-error", {hasText: "Enter a predicate or remove the empty assertion."}).waitFor();
    assert.equal(await fresh.getAttribute("aria-invalid"), "true", "the error is the empty field's");
    assert.equal(await record(), before, "a refused save stores nothing");
    await dlg.getByRole("button", {name: "Remove assertion"}).nth(count).click();
    assert.equal(await dlg.getByRole("textbox", {name: "Assertion"}).count(), count, "the trash removes its assertion");
    assert.ok(await page.evaluate(() => !!document.activeElement.closest("dialog[open]")), "the focus stays in the dialog");
    await dlg.getByRole("textbox", {name: "Display unit"}).fill("mV");
    await dlg.getByRole("button", {name: "Save calculation", exact: true}).click();
    await dlg.waitFor({state: "detached"});
    assert.equal(JSON.parse(await record()).displayUnit, "mV", "Save calculation stores the display unit");
    assert.deepEqual(page.errors, []);
    console.log("PASS edit calculation: focus, an assertion's error under it, its trash, Save calculation");
  } finally { await page.close(); }
}

const run = async browser => {
  for (const suite of [fixes, waiving, testpoints, ruleSets, projectOptions, rulesEditor, calculation]) await suite(browser);
};
module.exports = run;
if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  (async () => {
    const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
    try { await run(browser); } finally { await browser.close(); }
  })().catch(e => { console.error(e); process.exitCode = 1; });
}
