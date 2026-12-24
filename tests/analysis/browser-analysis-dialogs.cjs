"use strict";
// The analysis dialogs and tools do their job through their real controls (the migration onto the one builder):
// the VS Code keybinding import honours "Skip bindings that conflict", Component stress's "Only issues" filters
// its results, the paused Simulate dialog's primary resumes extensions, and the PDN analyser's "Analyse all
// rails" analyses. Run: node tests/analysis/browser-analysis-dialogs.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

module.exports = async function analysisDialogs(browser) {
  const page = await browser.newPage({viewport: {width: 1280, height: 800}, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(10000);
  const dialog = name => page.getByRole("dialog", {name, exact: true});
  try {
    await page.goto(pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText: "Sensor board"}).waitFor();

    // 1. Import VS Code keybindings: a conflicting binding is skipped while the box is ticked, added once it is not.
    await page.evaluate(() => WaffleNavHost.act("import-vscode-keybindings"));
    const keys = dialog("Import VS Code keybindings");
    const json = JSON.stringify([{key: "ctrl+shift+p", command: "workbench.action.files.save"}]);
    await keys.getByRole("textbox", {name: "VS Code keybindings JSON"}).fill(json);
    await keys.getByRole("table").getByText("Conflict", {exact: true}).waitFor();
    const conflict = await page.evaluate(json => WaffleVSCode.planKeybindings(json).rows.find(r => r.status === "conflict"), json);
    assert.ok(conflict, "the binding conflicts with an existing Waffle key");
    const bound = () => page.evaluate(({command, key}) => WaffleKeymap.bindingsFor(command).some(b => b.key === key), {command: conflict.command, key: conflict.atrium});
    assert.equal(await bound(), false);
    const skip = keys.getByRole("checkbox", {name: "Skip bindings that conflict with an existing Waffle key"});
    assert.equal(await skip.isChecked(), true, "skipping conflicts is on by default");
    await keys.getByRole("button", {name: "Import", exact: true}).click();
    await keys.locator(".ui-dialog-status").getByText(/0 applied, 1 skipped/).waitFor();
    assert.equal(await bound(), false, "Import skips the conflicting binding while the box is ticked");
    await skip.uncheck();
    await keys.getByRole("button", {name: "Import", exact: true}).click();
    await keys.locator(".ui-dialog-status").getByText(/1 applied, 0 skipped/).waitFor();
    assert.equal(await bound(), true, "Import adds the conflicting binding once skipping is off");
    await keys.getByRole("button", {name: "Close", exact: true}).click();
    await keys.waitFor({state: "detached"});

    // 2. Component stress: Only issues leaves the rows that need attention.
    await page.evaluate(async () => { await WaffleLazy.need("WaffleStress"); WaffleNavHost.act("component-stress"); });
    const stress = dialog("Component stress"), rows = stress.locator(".stress-table tbody tr");
    await rows.first().waitFor();
    const all = await rows.count(), oks = await rows.filter({has: page.locator(".ui-badge", {hasText: /^OK$/})}).count();
    assert.ok(oks > 0 && oks < all, `the demo board has OK rows and rows that need attention (${oks} of ${all})`);
    await stress.getByRole("checkbox", {name: "Only issues", exact: true}).check();
    await page.waitForFunction(n => document.querySelectorAll(".stress-table tbody tr").length === n, all - oks);
    assert.equal(await rows.filter({has: page.locator(".ui-badge", {hasText: /^OK$/})}).count(), 0, "Only issues hides the rows within their ratings");
    await stress.getByRole("checkbox", {name: "Only issues", exact: true}).uncheck();
    await page.waitForFunction(n => document.querySelectorAll(".stress-table tbody tr").length === n, all);
    await stress.getByRole("button", {name: "Close", exact: true}).click();
    await stress.waitFor({state: "detached"});

    // 3. Simulate while extensions are paused: the primary resumes them.
    await page.evaluate(async () => {
      const H = WaffleNavHost, ref = H.documentRefs().find(d => d.kind === "schematic");
      await H.selectDocument(ref.id);
      const X = await WaffleLazy.need("WaffleExtensions");
      await WaffleLazy.need("WaffleSimMenu");
      X.setSafeMode(true);
      H.act("simulate");
    });
    const paused = dialog("Resume extensions to simulate?");
    await paused.getByRole("button", {name: "Resume extensions", exact: true}).click();
    await paused.waitFor({state: "detached"});
    assert.equal(await page.evaluate(() => WaffleExtensions.safeMode), false, "Resume extensions resumes the extensions");

    // 4. PDN analyser: Analyse all rails analyses the board's rails.
    await page.evaluate(async () => {
      const H = WaffleNavHost, ref = H.documentRefs().find(d => d.kind === "pcb");
      await H.selectDocument(ref.id);
      await WaffleLazy.need("WafflePDNView");
      H.act("pdn-analysis");
    });
    const pdn = page.locator('[data-tool-surface="pdn"]');
    await pdn.getByRole("button", {name: "Analyse all rails", exact: true}).waitFor();
    assert.equal(await page.evaluate(() => WafflePDNView.state().result), null, "no rail is analysed before the press");
    await pdn.getByRole("button", {name: "Analyse all rails", exact: true}).click();
    await page.waitForFunction(() => WafflePDNView.state().result, null, {timeout: 30000});
    assert.ok(await page.evaluate(() => WafflePDNView.state().result), "the open rail has a result");

    assert.deepEqual(errors, [], "no page errors");
    console.log("PASS analysis dialogs: keybinding import skips conflicts, stress filters issues, Simulate resumes extensions, PDN analyses all rails");
  } finally { await page.close(); }
};

if (require.main === module)
  require("../support/standalone-chromium.cjs")(() => process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"},
    module.exports, error => { console.error(error); process.exitCode = 1; });
