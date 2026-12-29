"use strict";

// The output dialogs on the one builder (Export PDF, Print, Apply fab profile, Fab profiles, Fabrication outputs,
// Export 3D model, Export Altium project, the IDX notices, Open Altium project): each primary does its own work and
// no other, Cancel and Escape write nothing, Enter in a field starts no export, and a picked row keeps the focus.
// Every export answers an edit that lands in it, a cancelled save and a failed one alike (WaffleProjectSession.exportCheck, attempt).
// node tests/formats/browser-outputs-dialogs.js
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const appUrl = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;

module.exports = async function outputDialogs(browser) {
  const errors = [];
  let page;
  async function openDemo() {
    await page?.close();
    page = await browser.newPage({viewport: {width: 1280, height: 800}, reducedMotion: "reduce"});
    page.on("pageerror", e => errors.push(e.message));
    page.on("dialog", d => d.dismiss());
    page.setDefaultTimeout(20000);
    await page.goto(appUrl);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project()?.documents?.length);
    await page.evaluate(async () => {
      window.__exports = []; window.__prints = []; window.__sizes = {}; window.__acts = [];
      window.WaffleHost = {exportFile: async (name, data) => {
        window.__exports.push(name); window.__sizes[name] = data?.length ?? 0;
        if (name.endsWith("-Fabrication.zip")) window.__fabZip = data;
        return true;
      },
        printPDF: async name => { window.__prints.push(name); return true; }};
      // The commands a dialog runs through the host (DFM check).
      const act = WaffleNavHost.act;
      WaffleNavHost.act = (name, ...rest) => { window.__acts.push(name); return act.call(WaffleNavHost, name, ...rest); };
      await WaffleNavHost.selectDocument(WaffleNavHost.documentRefs().find(d => d.kind === "pcb").id);
    });
  }
  try {
    await openDemo();
    const run = action => page.evaluate(async action => {
      const host = WaffleNavHost, deps = WaffleLazy.forAction(action, host.doc()?.kind);
      if (deps) await WaffleLazy.need(deps);
      const own = action.startsWith("butter.") && WaffleKeymap.commands().find(c => c.id === action); // as the palette runs it
      if (own) host.executeKey(own); else host.act(action);
    }, action);
    const top = () => page.locator("dialog[open]").last();
    const written = () => page.evaluate(() => ({exports: window.__exports.splice(0), prints: window.__prints.splice(0)}));
    const closed = () => page.waitForFunction(() => !document.querySelector("dialog[open]"));
    const settle = () => page.waitForTimeout(400);
    const foot = d => d.locator("footer.ui-split-foot, .work-actions");

    async function exportFabZip() {
      await foot(top()).getByRole("button", {name: "Export fab ZIP"}).click();
      await closed();
      assert.deepEqual((await written()).exports, ["Sensor-interface-Fabrication.zip"]);
      return page.evaluate(async () => {
        const {parseGerber, parseExcellon} = await WaffleLazy.need("WaffleGerberParser");
        const files = WaffleZip.unzip(window.__fabZip);
        const dec = new TextDecoder("utf-8");
        const read = suffix => dec.decode(files.get("Sensor-interface" + suffix)).replace(/^\uFEFF/, "");
        const mask = parseGerber(read(".GBS")).flashes.find(f => f.ap.type === "R");
        return {opening: mask.ap.params, traces: parseGerber(read(".GTL")).drawCount, drills: parseExcellon(read("-Plated.TXT")).hits.length};
      });
    }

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
    // The warnings: one list item per warning, the same texts as the analysis.
    const expected = await page.evaluate(() => WaffleFabOutputs.warnings(WaffleFabOutputs.analyse(WaffleNavHost.project(), WaffleNavHost.doc())));
    assert.deepEqual(await d.locator(".ui-notice[data-tone=warning] li").allTextContents(), expected, "one item per warning");
    await d.getByRole("tab", {name: "Files"}).click();
    const file = d.getByRole("list", {name: "Files"}).locator(".ui-row").first();
    const name = await file.locator(".ui-row-title").textContent();
    // Each file's Export is a tab stop: Tab from the tab panel reaches the first one, and Enter there exports that file.
    await d.getByRole("tab", {name: "Files"}).focus();
    for (let i = 0; i < 3 && await page.evaluate(() => document.activeElement.tagName !== "BUTTON" || document.activeElement.getAttribute("role") === "tab"); i++) await page.keyboard.press("Tab");
    assert.ok(await file.getByRole("button", {name: "Export"}).evaluate(b => b === document.activeElement), "Tab reaches the first file's Export");
    assert.ok(await file.getByRole("button", {name: "Export"}).isVisible(), "a file's Export shows at rest");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => window.__exports.length === 1);
    assert.deepEqual((await written()).exports, [name], "a file's Export writes that file");
    const original = await exportFabZip();
    console.log("PASS Fabrication outputs: Export fab ZIP and a file's Export write their files; Enter writes nothing");

    // Component files (Gerber X3): off until ticked, then in the list of files and in the ZIP, which the background writer makes.
    await run("fab");
    const x3 = d.getByRole("checkbox", {name: "Component files (Gerber X3)"});
    await x3.waitFor();
    assert.equal(await x3.isChecked(), false);
    assert.deepEqual(await page.evaluate(() => [...WaffleImportFormats.unzip(window.__fabZip).keys()].filter(n => /\.gbr/.test(n))), []);
    await x3.focus();
    await page.keyboard.press("Space");
    await d.getByRole("tab", {name: "Files"}).click();
    for (const title of ["Sensor-interface-Components-Top.gbr", "Sensor-interface.gbrjob"]) await d.getByRole("list", {name: "Files"}).getByText(title, {exact: true}).waitFor();
    await exportFabZip();
    const placed = await page.evaluate(() => {
      const files = WaffleImportFormats.unzip(window.__fabZip), read = n => WaffleImportFormats.utf8(files.get("Sensor-interface" + n));
      const W = WafflePickAndPlace, fitted = W.fittedPlacements(WaffleFabOutputs.analyse(WaffleNavHost.project(), WaffleNavHost.doc()));
      return {parts: [...read("-Components-Top.gbr").matchAll(/^%TO\.C,(\w+)\*%\n%TO\.CRot,/gm)].map(m => m[1]).sort(), want: fitted.map(p => p.item.ref).sort(),
        named: JSON.parse(read(".gbrjob")).FilesAttributes.every(f => files.has(f.Path))};
    });
    assert.ok(placed.parts.length);
    assert.deepEqual([placed.parts, placed.named], [placed.want, true]);
    await run("fab");
    await x3.waitFor();
    assert.ok(await x3.isChecked(), "the choice is kept for the board");
    await x3.uncheck();
    await page.keyboard.press("Escape");
    await closed();
    console.log("PASS Fabrication outputs: component files are off until ticked, then listed and written with their job file");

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
    // Copper adds the copper layers to the model: the same export with it is larger.
    const sizeOf = async copper => {
      await run("step");
      d = top();
      await d.getByRole("combobox", {name: "Format"}).selectOption("step");
      const box = d.getByRole("checkbox", {name: "Copper", exact: true});
      if (await box.isChecked() !== copper) await d.getByText("Copper", {exact: true}).click();
      assert.equal(await box.isChecked(), copper, "the Copper caption toggles its checkbox");
      await foot(d).getByRole("button", {name: "Export…"}).click();
      await closed();
      const [file] = (await written()).exports;
      return page.evaluate(file => window.__sizes[file], file);
    };
    const plain = await sizeOf(false), withCopper = await sizeOf(true);
    await sizeOf(false);
    assert.ok(withCopper > plain, `Copper adds to the model: ${withCopper} > ${plain}`);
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
    assert.ok(counts.some(c => /\b1 region\b/.test(c)), "one region reads in the singular: " + counts.join(" | "));
    assert.ok(!counts.some(c => /\b1 (arcs|regions|classes|components)\b/.test(c)), "no plural after 1");
    await exportButton.click();
    await closed();
    assert.match((await written()).exports[0], /-altium-ascii\.zip$/);
    console.log("PASS Export Altium project (ASCII): counts pluralise and Export… writes the ZIP");

    // The design is copied when the worker is free. An edit meanwhile: neither dialog writes files under the old review.
    const edit = () => { const part = WaffleNavHost.doc().items.find(i => i.kind === "part"); WaffleNavHost.edit(() => { part.x += 1; }); };
    const editWhile = async (action, opened, during = edit) => {
      await page.evaluate(() => { const free = new Promise(resolve => { window.__free = resolve; }); window.__asked = false;
        window.__gesture = WaffleNavHost.afterWorkspaceGesture; WaffleNavHost.afterWorkspaceGesture = async copy => { window.__asked = true; await free; return copy(); }; });
      if (action) await run(action);
      await opened?.();
      await page.waitForFunction(() => window.__asked);
      await page.evaluate(during);
      await page.evaluate(() => { WaffleNavHost.afterWorkspaceGesture = window.__gesture; window.__free(); });
    };
    await editWhile("export-altium");
    d = top();
    await foot(d).locator("button:not([disabled])", {hasText: "Export…"}).click();
    await d.getByText("The project changed. Review the files again.").waitFor();
    assert.deepEqual((await written()).exports, []);
    await foot(d).locator("button:not([disabled])", {hasText: "Export…"}).click(); await closed();
    assert.equal((await written()).exports.length, 1, "the renewed review is written");
    await editWhile("export", () => top().getByRole("combobox", {name: "Format"}).selectOption("kicad-project"));
    d = top();
    await d.getByText("The design changed during export. Select the format again.").waitFor();
    assert.ok(await foot(d).getByRole("button", {name: "Export", exact: true}).isDisabled());
    assert.deepEqual((await written()).exports, []);
    await page.keyboard.press("Escape"); await closed();
    console.log("PASS an edit while an export waits for its worker: nothing is written");

    // Every other export that an edit lands in writes nothing, says so and stays usable; one whose save the user cancels
    // says nothing; a failed one names the reason. Then it writes its files.
    await page.evaluate(() => {
      WaffleNavHost.edit(() => { WaffleMCAD.store(WaffleNavHost.doc()).inbox = [{id: "a1", ident: {number: "1"}, status: "accepted"}]; });
      const {exportFile, printPDF} = WaffleHost, answer = write => (...file) => {
        if (window.__disk === "cancelled") return Promise.resolve(false);
        if (window.__disk) return Promise.reject(Error(window.__disk));
        return write(...file);
      };
      Object.assign(WaffleHost, {exportFile: answer(exportFile), printPDF: answer(printPDF)});
    });
    const disk = answer => page.evaluate(answer => { window.__disk = answer; }, answer);
    const CHANGED = "The design changed. Export again.", info = page.locator("#status");
    const total = async () => { const {exports, prints} = await written(); return exports.length + prints.length; };
    const wrote = async (count, why) => {
      for (const until = Date.now() + 20000; !await page.evaluate(n => window.__exports.length + window.__prints.length >= n, count);) { assert.ok(Date.now() < until, why); await page.waitForTimeout(50); }
      assert.equal(await total(), count, why);
    };
    // An export on the page, which no worker takes: during() runs once the page says so (when), or as soon as it starts.
    const onPage = (press, during, when) => press.evaluate((b, [during, when]) => {
      const act = Function("return (" + during + ")()");
      if (when) new MutationObserver((_, seen) => { if (document.querySelector(when)) { seen.disconnect(); act(); } }).observe(document.body, {childList: true, subtree: true, characterData: true, attributes: true});
      b.click();
      if (!when) act();
    }, [String(during), when]);
    await page.evaluate(async () => {
      WafflePrefs.set("butter.savedViews", true);
      await (await WaffleLazy.need("WaffleButterEditor")).apply("butter.savedViews.capture", {name: "Board"});
    });
    const views = page.locator(".panel-views [data-pane=views]"), dxfTool = page.locator(".bsh-dialog");
    const preparing = ".panel-views [data-pane=views] .ui-progress";
    // An export outside a dialog's footer: where it is, its button and its message line.
    const FAB_FILE = {ready: () => top().getByRole("tab", {name: "Files"}).click(), press: () => top().getByRole("listitem").filter({hasText: ".GTL"}).getByRole("button")};
    const DXF = {press: () => dxfTool.locator(".bsh-primary"), status: () => dxfTool.locator(".bsh-message"), close: () => page.locator("#dock-tab-board-shape").press("Delete")};
    const VIEWS = {press: () => views.getByRole("button", {name: "Export PDF…"}), status: () => views.locator(".docs-notice-slot"), close: () => run("butter.savedViews.panel")};
    const NOTES = {close: () => page.getByRole("dialog", {name: "Export notes"}).getByRole("button", {name: "Done"}).click()};
    // [action, its button (none: the command exports at once), files, on the page: what shows that it has started, place]
    for (const [action, button, count, started, place = {}] of [["export-pdf", "Export PDF…", 1, ""], ["export-pdf", "Print…", 1, ""], ["fab", "Export fab ZIP", 1], ["fab", "Export", 1, undefined, FAB_FILE], ["step", "Export…", 1],
      ["export-dxf", "Export DXF…", 1, undefined, DXF], ["butter.savedViews.panel", "Export PDF…", 1, preparing, VIEWS], ["export-ipc356", null, 1], ["export-idf", null, 2], ["export-idx-baseline", null, 1], ["export-idx-response", null, 1],
      ["export-netlist-kicad", null, 1], ["export-kicad-sym", null, 1, undefined, NOTES], ["export-schlib", null, 1], ["butter.odb.export", null, 1]]) {
      const label = action + (button ? " " + button : "");
      const surface = button && !place.status && top(), status = place.status?.() ?? (button ? surface.locator(".ui-dialog-status") : info);
      const press = place.press?.() ?? (button && foot(surface).getByRole("button", {name: button, exact: true}));
      const says = (text, why) => status.filter({hasText: text}).waitFor().catch(async () => assert.fail(label + " " + why + ": " + JSON.stringify(await status.allTextContents())));
      if (button) { await run(action); await place.ready?.(); await press.waitFor(); await page.waitForTimeout(300); }
      const start = () => button ? press.click() : run(action);
      if (started === undefined) await editWhile(null, start);
      else await onPage(press, edit, started);
      await says(CHANGED, "says that the design changed");
      assert.equal(await total(), 0, label + " writes nothing of a changed design");
      await disk("The disk is full.");
      await start(); await says("The disk is full.", "names the reason of a failure");
      await disk("cancelled");
      await page.evaluate(() => { WaffleNavHost.info("At rest"); WaffleToast.show("At rest"); });
      await start(); await page.waitForTimeout(1500);
      assert.equal(await info.textContent(), "At rest", label + " says nothing when it is cancelled");
      if (button) assert.doesNotMatch((await status.allTextContents()).join(""), /Working|Generating|cancel|changed|Exported|disk/i, label + " says nothing when it is cancelled");
      assert.equal(await page.locator(".ui-toast").textContent(), "At rest", label + " shows no toast when it is cancelled");
      await disk(null);
      await start();
      await wrote(count, label + " writes its files once");
      if (button) assert.doesNotMatch((await status.allTextContents()).join(""), /changed|disk/i, label + " leaves no earlier answer");
      if (place.close) await place.close();
      else if (button) { if (await surface.count()) await page.keyboard.press("Escape"); await closed(); }
    }
    console.log("PASS every export: an edit during it writes nothing and is said, a cancelled one is silent, a failure names its reason");

    // A choice changed during an export: it is said, and the preview that follows the choice does not take that away.
    await run("export-pdf");
    const pages = top().locator(".ui-dialog-status").filter({hasText: /^\d+ pages?/}), footer = top().getByRole("checkbox", {name: "Board footer and scale bar"});
    await pages.waitFor();
    await footer.evaluate(box => { window.__footer = box; });
    await onPage(foot(top()).getByRole("button", {name: "Export PDF…"}), () => window.__footer.click());
    await page.waitForTimeout(2000);
    assert.equal(await top().locator(".ui-dialog-status").textContent(), "The output settings changed. Export again.");
    assert.equal(await total(), 0);
    await footer.click(); await pages.waitFor();
    await page.keyboard.press("Escape"); await closed();

    // Another tab, document or selection, or a pour that lands, is no change of the design: the file is written.
    const sheet = async () => { await WaffleNavHost.selectDocument(WaffleNavHost.documentRefs().find(d => d.kind === "schematic").id); };
    const board = () => page.evaluate(() => WaffleNavHost.selectDocument(WaffleNavHost.documentRefs().find(d => d.kind === "pcb").id));
    await run("export-dxf");
    await editWhile(null, () => DXF.press().click(), () => document.querySelector("#bsh-tab-dims").click());
    await wrote(1, "the DXF is written after a switch to another tab of the tool");
    await DXF.status().filter({hasText: /^Exported/}).waitFor();
    await dxfTool.getByRole("tab", {name: "Export DXF"}).click();
    await editWhile(null, () => DXF.press().click(), sheet);
    await wrote(1, "the DXF is written after a switch to the schematic");
    await info.filter({hasText: /^Exported/}).waitFor();
    await board(); await DXF.close();
    await run("butter.savedViews.panel"); await VIEWS.press().waitFor(); await page.waitForTimeout(300);
    await onPage(VIEWS.press(), async () => { WaffleNavHost.select([WaffleNavHost.doc().items.find(i => i.kind === "part").id]); await WaffleNavHost.selectDocument(WaffleNavHost.documentRefs().find(d => d.kind === "schematic").id); WaffleNavHost.derive(() => {}, {source: "pours"}); }, preparing);
    await wrote(1, "the saved views are written after another selection and document");
    await board(); await VIEWS.close();
    console.log("PASS a changed choice during an export stays said; another tab, document or selection does not stop one");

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
    // Each vendor group is one list and one tab stop (main had no arrow keys here; every row was a stop): ↓ moves the
    // focus in the group, Enter picks.
    assert.equal(await d.locator(".ui-manager-side [role=option][tabindex='0']").count(), await d.locator(".ui-manager-side [role=listbox]").count());
    await page.keyboard.press("ArrowDown");
    const third = await page.evaluate(() => document.activeElement.querySelector(".ui-row-title").textContent);
    await page.keyboard.press("Enter");
    assert.equal(await d.getByRole("option", {selected: true}).locator(".ui-row-title").textContent(), third, "↓ then Enter picks the next row");
    let before = await revision();
    await foot(d).getByRole("button", {name: "Cancel"}).click();
    await closed();
    assert.equal(await revision(), before, "Cancel applies nothing");
    // DFM check closes the dialog and runs the DFM check.
    await run("fab-preset");
    await top().locator("table").first().waitFor();
    await page.evaluate(() => { window.__acts.length = 0; });
    await foot(top()).getByRole("button", {name: "DFM check"}).click();
    await page.waitForFunction(() => window.__acts.includes("dfm-check"));
    assert.equal(await revision(), before, "DFM check applies nothing");
    await page.evaluate(() => { for (const x of document.querySelectorAll("dialog[open]")) x.close(); });
    await closed();
    await run("fab-preset");
    d = top();
    await d.locator("table").first().waitFor();
    before = await revision();
    await foot(d).getByRole("button", {name: "Apply profile"}).click();
    await closed();
    assert.notEqual(await revision(), before, "Apply profile applies");
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().fabPreset.id), "jlcpcb-2l");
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
    // The board check sits at the footer's start, neutral, and stays beside a command's message.
    const boardCheck = d.locator(".ui-split-foot-start > .ui-status-line").first();
    assert.match(await boardCheck.textContent(), /board/);
    assert.equal(await boardCheck.getAttribute("data-tone"), null, "the board check is neutral");
    assert.equal(await d.getByRole("combobox", {name: "How to apply"}).inputValue(), "replace");
    const checked = await boardCheck.textContent();
    await foot(d).getByRole("button", {name: "Apply profile"}).click();
    await d.getByRole("status").filter({hasText: /^Applied\./}).waitFor();
    assert.notEqual(await revision(), before, "Apply profile applies");
    assert.match(await boardCheck.textContent(), /board/, "the board check stays after Apply: " + checked);
    await page.keyboard.press("Escape");
    await closed();

    // #659: the preset adds scoped rules. Preview and export must both use the edited board.
    await run("fab");
    await d.getByRole("tab", {name: "Gerber"}).waitFor();
    assert.match(await foot(d).innerText(), /2 copper layers/);
    const edited = await exportFabZip();
    assert.ok(edited.traces > 0 && edited.drills > 0);
    assert.notDeepEqual(original.opening, edited.opening);
    assert.deepEqual(edited.opening, [1.75, 1.75], "JLCPCB zero mask expansion on the 1.75 mm pad");
    console.log("PASS Fabrication outputs after both profile applications: ZIP contains copper, drills and updated mask");

    await run("fabProfiles");
    await d.locator("table").first().waitFor();
    // Save current rules names the new profile in place; the focus lands on its row. Delete moves it to the next row.
    await d.getByRole("button", {name: "Save current rules…"}).click();
    await page.keyboard.press("ControlOrMeta+A");
    await page.keyboard.type("Probe rules");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.activeElement?.matches?.(".ui-row[aria-selected=true]"));
    assert.equal(await page.evaluate(() => document.activeElement.querySelector(".ui-row-title").textContent), "Probe rules", "the new profile's row has the focus");
    await d.getByRole("button", {name: "Delete"}).click();
    await page.waitForFunction(() => document.activeElement?.matches?.(".ui-row[aria-selected=true]"));
    assert.ok(!await page.evaluate(() => [...document.querySelectorAll(".ui-row-title")].some(t => t.textContent === "Probe rules")), "the profile is deleted");
    assert.ok(await page.evaluate(() => !!document.activeElement.closest("dialog")), "the focus stays in the dialog after Delete");
    await page.keyboard.press("Escape");
    await closed();
    console.log("PASS Fab profiles: Enter applies nothing, Apply profile applies and stays open, the board check stays, a named or deleted profile keeps the focus on a row");

    // With two boards, choosing the other one renames the dialog after it: Fabrication outputs and Export 3D model.
    await page.evaluate(async () => {
      const p = structuredClone(WaffleNavHost.project()), board = structuredClone(p.documents.find(d => d.kind === "pcb"));
      p.documents.push({...board, id: "second-board", name: "Second board"});
      await WaffleNavHost.replaceProject(p, {force: true, dirty: false});
      await WaffleNavHost.selectDocument(p.documents.find(d => d.kind === "pcb").id);
    });
    for (const [action, title] of [["fab", "Fabrication outputs"], ["step", "Export 3D model"]]) {
      await run(action);
      d = top();
      const board = d.getByRole("combobox", {name: "Board", exact: true});
      await board.waitFor();
      assert.equal(await d.locator("h2").textContent(), title + " · Sensor board");
      await board.selectOption({label: "Second board"});
      assert.equal(await d.locator("h2").textContent(), title + " · Second board", title + " names the board it outputs");
      await page.keyboard.press("Escape");
      await closed();
    }
    console.log("PASS Fabrication outputs and Export 3D model name the board chosen");

    // A project left during an export: its answer is not shown in the next one.
    for (const action of ["export-netlist-kicad", "butter.odb.export"]) {
      await editWhile(action, undefined, () => WaffleNavHost.replaceProject({...structuredClone(WaffleNavHost.project()), id: WaffleUUID.next(), name: "Another"}, {force: true, dirty: false}));
      assert.equal(await page.evaluate(() => WaffleNavHost.project().name), "Another");
      await page.waitForTimeout(1500);
      assert.deepEqual((await written()).exports, []);
      assert.doesNotMatch(await page.locator("#status").textContent(), /Export again/);
    }
    console.log("PASS an export of a project that was left says nothing in the next one");

    // A live edit can introduce the first scoped rule after the dialog took its snapshot.
    await openDemo();
    await run("fab");
    await top().getByRole("tab", {name: "Gerber"}).waitFor();
    await run("fab-preset");
    await foot(top()).getByRole("button", {name: "Apply profile"}).click();
    await top().getByRole("tab", {name: "Gerber"}).waitFor();
    assert.deepEqual(await exportFabZip(), edited, "a live profile edit exports the same updated board as reopening");
    console.log("PASS Fabrication outputs refreshes after the first scoped rule is applied while open");

    // A remembered Gerber choice must not pin inherited pick-and-place settings.
    await openDemo();
    await page.evaluate(async () => {
      const [R] = await WaffleLazy.need(["WaffleRevisionsUI", "WaffleFabOutputs"]);
      const h = WaffleNavHost;
      window.setAssembly = (assembler, centroidMode) => h.edit(() => {
        WafflePickAndPlace.setProjectSettings(h.project(), {assembler, centroidMode});
      }, "Assembly settings", [{fields:["pickAndPlace"]}]);
      await R.newFrom({}, null);
      window.setAssembly("jlcpcb", "origin");
      await R.newFrom({}, null);
      window.setAssembly("pcbway", "pad-mean");
    });
    const readme = async () => {
      await exportFabZip();
      return page.evaluate(() => new TextDecoder("utf-8").decode(WaffleZip.unzip(window.__fabZip).get("Sensor-interface-Fabrication-Readme.txt")).replace(/^\uFEFF/, ""));
    };
    const units = top().getByRole("combobox", {name:"Gerber units"});
    await run("fab");
    await units.selectOption("in");
    await page.keyboard.press("Escape");
    await closed();
    await page.evaluate(() => window.setAssembly("pcbway", "pad-bbox"));
    await run("fab");
    assert.equal(await units.inputValue(), "in");
    assert.match(await readme(), /centroid pad-bbox, assembler profile pcbway/);

    // Explicit overrides survive reopening the same board but not a same-ID draft switch.
    await run("fab");
    await top().getByRole("tab", {name:"Assembly"}).click();
    await top().getByRole("combobox", {name:"Pick and place centroid"}).selectOption("pad-mean");
    await page.keyboard.press("Escape");
    await closed();
    await run("fab");
    assert.match(await readme(), /centroid pad-mean, assembler profile pcbway/);
    assert.equal(await page.evaluate(async () => (await WaffleRevisionsUI.switchDraft({}, "A"))?.letter), "A");
    await run("fab");
    assert.equal(await units.inputValue(), "mm");
    assert.match(await readme(), /centroid origin, assembler profile jlcpcb/);
    console.log("PASS Fabrication ZIP inherits the active draft's pick-and-place settings");

    // A saved BOM filter must work on the first output, before the BOM panel opens.
    await openDemo();
    assert.equal(await page.evaluate(async () => {
      await WaffleLazy.need("WaffleOutputJobs");
      const p = Waffle.clone(WaffleNavHost.project());
      WaffleBOM.saveView(p, {name:"One resistor", query:'part where ref = "R1"'});
      const run = WaffleOutputJobs.run(p, {name:"Filtered", outputs:[{id:"parts", kind:"bom", options:{view:"One resistor"}}]});
      if (!run.report.ok) throw Error(run.report.outputs[0].message);
      return run.boms.get("parts").length;
    }), 1);
    assert.deepEqual(errors, []);
  } finally { await page?.close(); }
};

if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  (async () => {
    const browser = await chromium.launch({channel: "chrome", headless: true});
    try { await module.exports(browser); } finally { await browser.close(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
