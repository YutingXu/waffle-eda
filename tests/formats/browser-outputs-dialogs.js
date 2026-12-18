"use strict";

// The output dialogs on the one builder (Export PDF, Print, Apply fab profile, Fab profiles, Fabrication outputs,
// Export 3D model, Export Altium project, the IDX notices, Open Altium project): each primary does its own work and
// no other, Cancel and Escape write nothing, Enter in a field starts no export, and a picked row keeps the focus.
// node tests/formats/browser-outputs-dialogs.js
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const appUrl = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;

module.exports = async function outputDialogs(browser) {
  const page = await browser.newPage({viewport: {width: 1280, height: 800}, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("dialog", d => d.dismiss());
  page.setDefaultTimeout(20000);
  try {
    await page.goto(appUrl);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project()?.documents?.length);
    await page.evaluate(async () => {
      window.__exports = []; window.__prints = [];
      window.WaffleHost = {exportFile: async name => { window.__exports.push(name); return true; }, printPDF: async name => { window.__prints.push(name); return true; }};
      await WaffleNavHost.selectDocument(WaffleNavHost.documentRefs().find(d => d.kind === "pcb").id);
    });
    const run = action => page.evaluate(async action => {
      const host = WaffleNavHost, deps = WaffleLazy.forAction(action, host.doc()?.kind);
      if (deps) await WaffleLazy.need(deps);
      host.act(action);
    }, action);
    const top = () => page.locator("dialog[open]").last();
    const written = () => page.evaluate(() => ({exports: window.__exports.splice(0), prints: window.__prints.splice(0)}));
    const closed = () => page.waitForFunction(() => !document.querySelector("dialog[open]"));
    const settle = () => page.waitForTimeout(400);
    const foot = d => d.locator("footer.ui-split-foot, .work-actions");

    // Export PDF: Enter in a field and Escape write nothing; Export PDF… writes a PDF and Print… prints.
    await run("export-pdf");
    let d = top();
    await d.locator(".ui-thumb img").first().waitFor();
    assert.match(await d.locator("h2").textContent(), /^Export PDF · /);
    assert.deepEqual(await foot(d).getByRole("button").allTextContents(), ["Print…", "Cancel", "Export PDF…"]);
    await d.getByRole("textbox", {name: "Document number"}).press("Enter");
    await settle();
    assert.deepEqual(await written(), {exports: [], prints: []}, "Enter in a field exports nothing");
    await foot(d).getByRole("button", {name: "Export PDF…"}).click();
    await page.waitForFunction(() => window.__exports.length === 1);
    assert.deepEqual(await written(), {exports: ["Sensor interface.pdf"], prints: []});
    await foot(d).getByRole("button", {name: "Print…"}).click();
    await page.waitForFunction(() => window.__prints.length === 1);
    assert.deepEqual((await written()).exports, [], "Print… prints and exports nothing");
    await page.keyboard.press("Escape");
    await closed();
    console.log("PASS Export PDF: its primary exports, Print… prints, Enter in a field and Escape write nothing");

    // Fabrication outputs: Enter in a field exports nothing; Export fab ZIP writes the ZIP; a file's Export writes that file.
    await run("fab");
    d = top();
    await d.getByRole("tab", {name: "Gerber"}).waitFor();
    assert.match(await d.locator("h2").textContent(), /^Fabrication outputs · /);
    await d.getByRole("textbox", {name: "File names"}).press("Enter");
    await settle();
    assert.deepEqual((await written()).exports, [], "Enter in a field exports nothing");
    await d.getByRole("tab", {name: "Files"}).click();
    const file = d.getByRole("list", {name: "Files"}).locator(".ui-row").first();
    const name = await file.locator(".ui-row-title").textContent();
    await file.hover();
    await file.getByRole("button", {name: "Export"}).click();
    await page.waitForFunction(() => window.__exports.length === 1);
    assert.deepEqual((await written()).exports, [name], "a file's Export writes that file");
    await foot(d).getByRole("button", {name: "Export fab ZIP"}).click();
    await closed();
    assert.deepEqual((await written()).exports, ["Sensor-interface-Fabrication.zip"]);
    console.log("PASS Fabrication outputs: Export fab ZIP and a file's Export write their files; Enter writes nothing");

    // Export 3D model: Enter in the Format select exports nothing; Export… writes the chosen format; Cancel writes nothing.
    await run("step");
    d = top();
    await d.getByRole("combobox", {name: "Format"}).waitFor();
    assert.equal(await d.locator("h2").textContent(), "Export 3D model · Sensor board");
    await d.getByRole("combobox", {name: "Format"}).press("Enter");
    await page.keyboard.press("Escape");
    await settle();
    assert.deepEqual((await written()).exports, [], "Enter in the Format select exports nothing");
    if (await d.isVisible()) await foot(d).getByRole("button", {name: "Cancel"}).click();
    await closed();
    await run("step");
    d = top();
    await d.getByRole("combobox", {name: "Format"}).selectOption("glb");
    await foot(d).getByRole("button", {name: "Export…"}).click();
    await closed();
    assert.deepEqual((await written()).exports, ["Sensor board.glb"]);
    console.log("PASS Export 3D model: Export… writes the chosen format; Enter and Cancel write nothing");

    // The IDX changes notice without a baseline: the focus starts on Cancel; Export baseline… writes the baseline.
    await run("export-idx-changes");
    d = top();
    await d.getByRole("button", {name: "Export baseline…"}).waitFor();
    assert.equal(await d.locator("h2").textContent(), "Export IDX changes");
    assert.equal(await page.evaluate(() => document.activeElement.textContent), "Cancel");
    await page.keyboard.press("Enter");
    await closed();
    assert.deepEqual((await written()).exports, [], "Enter on the starting focus cancels");
    await run("export-idx-changes");
    await top().getByRole("button", {name: "Export baseline…"}).click();
    await page.waitForFunction(() => window.__exports.length === 1);
    assert.match((await written()).exports[0], /baseline\.idx$/);
    // With the baseline, nothing changed: a lone Close.
    await run("export-idx-changes");
    d = top();
    await d.getByRole("button", {name: "Close"}).waitFor();
    assert.deepEqual(await foot(d).getByRole("button").allTextContents(), ["Close"]);
    await page.keyboard.press("Escape");
    await closed();
    await run("export-idx-response");
    d = top();
    assert.deepEqual(await foot(d).getByRole("button").allTextContents(), ["Cancel", "Import MCAD changes…"]);
    await page.keyboard.press("Escape");
    await closed();
    console.log("PASS IDX notices: Cancel starts the focus, Export baseline… exports, a lone Close when nothing changed");

    // Export Altium project: counts read in the singular for one; Export… writes the ZIP.
    await run("export-altium");
    d = top();
    const exportButton = foot(d).getByRole("button", {name: "Export…"});
    await page.waitForFunction(() => { const b = [...document.querySelectorAll("dialog[open] button")].find(x => x.textContent === "Export…"); return b && !b.disabled; }, null, {timeout: 60000});
    assert.equal(await d.locator("h2").textContent(), "Export Altium project (ASCII)");
    assert.equal(await page.evaluate(() => document.activeElement.textContent), "Cancel", "the focus starts on Cancel, as before");
    const counts = await d.getByRole("list", {name: "Files"}).locator(".ui-row-detail").allTextContents();
    assert.ok(counts.some(c => /\b1 arc\b/.test(c)), "one arc reads in the singular: " + counts.join(" | "));
    assert.ok(!counts.some(c => /\b1 (arcs|classes|components)\b/.test(c)), "no plural after 1");
    await exportButton.click();
    await closed();
    assert.match((await written()).exports[0], /-altium-ascii\.zip$/);
    console.log("PASS Export Altium project (ASCII): counts pluralise and Export… writes the ZIP");

    // Last: applying a fab preset and a profile leaves Fabrication outputs failing on main too (the board geometry
    // revision expires), so the outputs above run first.
    // Apply fab profile: Enter and Space pick a row and keep the focus on it; Cancel applies nothing; Apply profile applies.
    const revision = () => page.evaluate(() => WaffleNavHost.revision());
    await run("fab-preset");
    d = top();
    await d.locator("table").first().waitFor();
    const second = d.getByRole("option").nth(1);
    await second.focus();
    await page.keyboard.press("Enter");
    assert.equal(await d.getByRole("option", {selected: true}).textContent(), await d.getByRole("option").nth(1).textContent());
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-selected")), "true", "the picked row keeps the focus");
    await page.keyboard.press("Space");
    let before = await revision();
    await foot(d).getByRole("button", {name: "Cancel"}).click();
    await closed();
    assert.equal(await revision(), before, "Cancel applies nothing");
    await run("fab-preset");
    d = top();
    await d.locator("table").first().waitFor();
    before = await revision();
    await foot(d).getByRole("button", {name: "Apply profile"}).click();
    await closed();
    assert.notEqual(await revision(), before, "Apply profile applies");
    assert.ok(await page.evaluate(() => !!WaffleNavHost.doc().fabPreset), "the board records the profile");
    console.log("PASS Apply fab profile: rows pick by key and keep the focus; Cancel applies nothing, Apply profile applies");

    // Fab profiles: Enter in the Rules select applies nothing; Apply profile applies and keeps the dialog open.
    await run("fabProfiles");
    d = top();
    await d.locator("table").first().waitFor();
    before = await revision();
    await d.getByRole("combobox", {name: "How to apply"}).press("Enter");
    await page.keyboard.press("Escape").catch(() => {});
    await settle();
    if (!await d.isVisible()) { await run("fabProfiles"); d = top(); await d.locator("table").first().waitFor(); }
    assert.equal(await revision(), before, "Enter in the Rules select applies nothing");
    await foot(d).getByRole("button", {name: "Apply profile"}).click();
    await d.getByRole("status").filter({hasText: /^Applied\./}).waitFor();
    assert.notEqual(await revision(), before, "Apply profile applies");
    await page.keyboard.press("Escape");
    await closed();
    console.log("PASS Fab profiles: Enter applies nothing, Apply profile applies and stays open");

    assert.deepEqual(errors, []);
  } finally { await page.close(); }
};

if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  (async () => {
    const browser = await chromium.launch({channel: "chrome", headless: true});
    try { await module.exports(browser); } finally { await browser.close(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
