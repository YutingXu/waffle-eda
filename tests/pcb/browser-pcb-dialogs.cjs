"use strict";
// The pcb-editing dialogs through the real app: Teardrops (its scope, Add, Remove and the count it reports, and Enter
// in a field leaves the board alone) and Length tuning properties (one Enter after editing Mitre applies and closes,
// as the form on main did).
// Run: node tests/pcb/browser-pcb-dialogs.cjs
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
  return page;
}
const teardrops = page => page.evaluate(() => WaffleNavHost.doc().items.filter(i => i.teardrop === true || String(i.groupId || "").startsWith("teardrop:")).length);
const said = page => page.evaluate(() => document.querySelector("#status")?.textContent || "");

async function teardropDialog(browser) {
  const page = await openDemo(browser);
  try {
    const dialog = page.getByRole("dialog", {name: "Teardrops", exact: true});
    const open = async () => { await page.evaluate(() => WaffleNavHost.act("teardrops")); await dialog.waitFor(); };

    // Enter on the Scope select, where focus starts, adds nothing and keeps the dialog open.
    await open();
    assert.ok(await dialog.getByRole("combobox", {name: "Scope"}).evaluate(n => n === document.activeElement), "focus starts on Scope");
    await page.keyboard.press("Enter");
    assert.equal(await dialog.isVisible(), true, "Enter on Scope keeps the dialog open");
    assert.equal(await teardrops(page), 0, "Enter on Scope adds no teardrops");

    // Selected objects only: one pad's teardrops; then every object: more.
    await dialog.getByRole("button", {name: "Cancel", exact: true}).click();
    const pad = await page.evaluate(() => {
      const h = WaffleNavHost, d = h.doc(), t = d.items.find(i => i.kind === "track" && i.net);
      h.select([t.id]); return t.id;
    });
    await open();
    assert.equal(await dialog.getByRole("combobox", {name: "Scope"}).inputValue(), "selection", "a selection starts the scope on it");
    await dialog.getByRole("button", {name: "Add", exact: true}).click();
    await dialog.waitFor({state: "detached"});
    const some = await teardrops(page);
    assert.ok(some > 0, "Add on the selection adds teardrops (" + pad + ")");
    assert.match(await said(page), new RegExp("^" + some + " teardrops added"), "the status counts what Add made");
    await page.evaluate(() => WaffleNavHost.select([]));
    await open();
    assert.equal(await dialog.getByRole("combobox", {name: "Scope"}).inputValue(), "all");
    await dialog.getByRole("button", {name: "Add", exact: true}).click();
    await dialog.waitFor({state: "detached"});
    const all = await teardrops(page);
    assert.ok(all > some, "Add on all objects adds more teardrops (" + all + " after " + some + ")");

    // Remove takes every teardrop off and says how many.
    await open();
    await dialog.getByRole("button", {name: "Remove", exact: true}).click();
    await dialog.waitFor({state: "detached"});
    assert.equal(await teardrops(page), 0, "Remove takes the teardrops off");
    assert.match(await said(page), new RegExp("^" + all + " teardrops removed"));
    assert.deepEqual(page.errors, []);
    console.log("PASS teardrops dialog: Enter adds nothing, scope, Add, Remove and their counts");
  } finally { await page.close(); }
}

// Waits on the library: a number field's Enter runs the dialog's default action, as a form submit did on main.
async function lengthPropertiesEnter(browser) {
  const page = await openDemo(browser);
  try {
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleLength");
      window.applied = [];
      const L = WaffleLength;
      L.properties({style: "accordion", sides: 1, target: 36, tolerance: .1, amplitude: 1, gap: .3, miter: .5, rounding: 0,
        styles: Object.entries(L.STYLES).map(([value, label]) => ({value, label})), roundings: L.ROUNDINGS.map(v => ({value: String(v), label: v + " %"}))},
        {unit: "mm", apply: values => window.applied.push(values), closed: () => {}});
    });
    const dialog = page.getByRole("dialog", {name: "Length tuning properties", exact: true});
    const mitre = dialog.getByLabel("Mitre", {exact: true});
    await mitre.fill("60");
    await mitre.press("Enter");
    await dialog.waitFor({state: "detached"});
    assert.equal(await page.evaluate(() => window.applied.length && window.applied[0].miter), .6, "one Enter applies the edited Mitre");
    console.log("PASS length tuning properties: one Enter after editing Mitre applies and closes");
  } finally { await page.close(); }
}

module.exports = async browser => { await teardropDialog(browser); await lengthPropertiesEnter(browser); };
if (require.main === module) (async () => {
  const {chromium} = require("../support/playwright.cjs");
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  try { await module.exports(browser); } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
