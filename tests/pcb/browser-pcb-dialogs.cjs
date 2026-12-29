"use strict";
// The pcb-editing dialogs through the real app: Teardrops (its scope, Add, Remove and the count it reports, and Enter
// in a field leaves the board alone), Length tuning properties (one Enter after editing Mitre applies and closes,
// as the form on main did) and the arrow keys of Layer sets and Component classes.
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

    // A rebuild that fails after an edit is reported; the edit stands.
    await open();
    await dialog.getByRole("button", {name: "Add", exact: true}).click();
    await dialog.waitFor({state: "detached"});
    const failed = await page.evaluate(() => {
      const h = WaffleNavHost, real = WaffleTeardrops, count = () => WaffleDiagnostics.failures().javascriptErrors, before = count();
      const track = h.doc().items.find(i => i.kind === "track" && h.doc().items.some(t => t.teardropTrack === i.id));
      const broken = {...real, rebuild() { throw Error("boom"); }};
      globalThis.WaffleTeardrops = broken;
      WaffleKernelHost.provide("teardrops", broken);
      try { h.edit(() => { track.layer = track.layer === "Top" ? "Bottom" : "Top"; }, undefined, [track.id]); } finally { globalThis.WaffleTeardrops = real; WaffleKernelHost.provide("teardrops", real); }
      return {told: count() - before, left: h.doc().items.filter(t => t.teardropTrack === track.id).length};
    });
    assert.deepEqual(failed, {told: 1, left: 0});
    assert.deepEqual(page.errors, []);
    console.log("PASS teardrops dialog: Enter adds nothing, scope, Add, Remove, their counts and a failed rebuild");
  } finally { await page.close(); }
}

// Length tuning properties was a form on main: one Enter in a number field runs Apply (the builder's `form`).
async function lengthPropertiesEnter(browser) {
  const page = await openDemo(browser);
  try {
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleLengthUI");
      window.applied = [];
      const L = WaffleLength;
      WaffleLengthUI.properties({style: "accordion", sides: 1, target: 36, tolerance: .1, amplitude: 1, gap: .3, miter: .5, rounding: 0,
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

// The choosers whose arrow keys worked on main: Layer sets (↑/↓ move the focus, Enter shows the set) and Component
// classes' side list (↑/↓ choose the class). Each list is one tab stop.
async function chooserKeys(browser) {
  const page = await openDemo(browser);
  try {
    await page.evaluate(() => WaffleNavHost.act("layer-sets"));
    const sets = page.getByRole("dialog", {name: "Layer sets", exact: true});
    const list = sets.getByRole("listbox", {name: "Layer sets", exact: true});
    await list.waitFor();
    assert.equal(await list.locator('[tabindex="0"]').count(), 1, "Layer sets' list is one tab stop");
    assert.equal(await page.evaluate(() => document.activeElement.textContent), "All layersBuilt in", "focus starts on the first set");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector('dialog[open] [role=option][aria-selected="true"]')?.textContent.startsWith("Plane layers"));
    await page.keyboard.press("End");
    assert.equal(await page.evaluate(() => document.activeElement.textContent), "Mechanical layersBuilt in", "End reaches the last set");
    await page.keyboard.press("Escape");
    await sets.waitFor({state: "detached"});

    await page.evaluate(() => WaffleNavHost.act("component-classes"));
    const side = page.getByRole("listbox", {name: "Component classes", exact: true});
    await side.waitFor();
    // The demo board has one generated class; the + names a second in place.
    await page.getByRole("button", {name: "New class", exact: true}).click();
    await page.keyboard.press("Enter");
    await side.getByRole("option").nth(1).waitFor();
    const names = await side.getByRole("option").evaluateAll(rows => rows.map(r => r.querySelector(".ui-row-title").textContent));
    assert.ok(names.length >= 2, "the demo board has classes to step through (" + names + ")");
    assert.equal(await side.locator('[tabindex="0"]').count(), 1, "the class list is one tab stop");
    await side.locator('[tabindex="0"]').focus();
    const chosen = name => page.waitForFunction(name => document.querySelector('[aria-label="Component classes"] [aria-selected="true"] .ui-row-title')?.textContent === name, name);
    await page.keyboard.press("Home");
    await chosen(names[0]);
    await page.keyboard.press("ArrowDown");
    await chosen(names[1]);
    assert.equal(await page.evaluate(() => document.activeElement.querySelector(".ui-row-title")?.textContent), names[1], "focus follows the chosen class");
    await page.keyboard.press("ArrowUp");
    await chosen(names[0]);
    assert.deepEqual(page.errors, []);
    console.log("PASS chooser keys: Layer sets and Component classes, one tab stop each, arrows as on main");
  } finally { await page.close(); }
}

module.exports = async browser => { await teardropDialog(browser); await lengthPropertiesEnter(browser); await chooserKeys(browser); };
if (require.main === module) (async () => {
  const {chromium} = require("../support/playwright.cjs");
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  try { await module.exports(browser); } finally { await browser.close(); }
})().catch(e => { console.error(e); process.exitCode = 1; });
