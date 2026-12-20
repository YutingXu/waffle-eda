"use strict";
// The Library's editors and generators through their real dialogs (lib-editors): each main action does its own job,
// an editor shows its unsaved mark in all four forms (footprint and symbol editor, as a dialog and as a document tab),
// and every way of leaving an editor with unsaved changes asks the app's save question once, while a clean editor
// leaves without asking: the dialog's Cancel and Escape, the tab's × and Escape, Re-open in IPC wizard… and a project
// switch with an editor tab open. Node: node tests/library/browser-library-editors.js

const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

module.exports = async function libraryEditors(browser) {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}}), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  const question = page.locator("dialog.doc-tabs-dialog[open]");
  const asked = () => question.count();
  const answer = async label => { await question.getByRole("button", {name: label, exact: true}).click(); await question.waitFor({state: "detached"}); };
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText: "Sensor board"}).waitFor();
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleLibrary", "WaffleUIKit", "WaffleDocViews", "WaffleDocTabs", "WaffleSymbolWizard", "WaffleLibraryEditor"]);
      window.commits = [];
      window.record = (def, place, edit) => { commits.push({name: def.name, place: !!place, edit: !!edit}); };
    });
    const commits = () => page.evaluate(() => commits.splice(0));

    // b3-16: Add to library and Add and place each commit once, with their own place flag.
    for (const [label, place] of [["Add to library", false], ["Add and place", true]]) {
      await page.evaluate(() => WaffleFootprintWizard.open({commit: record}));
      const wizard = page.getByRole("dialog", {name: "IPC-7351B footprint wizard"});
      await wizard.getByRole("button", {name: label, exact: true}).click();
      await wizard.waitFor({state: "detached"});
      assert.deepEqual((await commits()).map(c => c.place), [place], `${label} commits with place ${place}`);
    }

    // b3-21: Add to library and Add and place each commit once, with their own place flag; focus starts on the name.
    for (const [label, place] of [["Add to library", false], ["Add and place", true]]) {
      await page.evaluate(() => WaffleLibraryEditor.open({library: WaffleNavHost.project().library, target: "schematic",
        commit: (def, andPlace) => { commits.push({name: def.name, place: !!andPlace}); }}));
      const form = page.getByRole("dialog", {name: "New component"});
      await form.waitFor();
      assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-label")), "Component name", "focus starts on Component name");
      await page.keyboard.type("Sensor link");
      await form.getByRole("button", {name: label, exact: true}).click();
      await form.waitFor({state: "detached"});
      assert.deepEqual(await commits(), [{name: "Sensor link", place}], `${label} adds the named component`);
    }

    // b3-34: Smart typing decides what GND becomes (power with it, its typed type without it).
    const gndType = () => page.evaluate(() => wizard.result().pins.find(p => p.base === "GND")?.electrical);
    await page.evaluate(() => { window.wizard = WaffleSymbolWizard.open({library: [], text: "1 GND input\n2 OUT output"}); });
    const symbolWizard = page.getByRole("dialog", {name: "Symbol wizard"});
    const smart = await gndType();
    await symbolWizard.getByRole("checkbox", {name: "Smart typing", exact: true}).uncheck();
    assert.notEqual(await gndType(), smart, "Smart typing off keeps GND's typed type");
    await symbolWizard.getByRole("button", {name: "Cancel", exact: true}).click();

    // b3-13: Hide markers hides the check markers on the canvas and says Show markers; it shows them again.
    await page.evaluate(() => { window.fe = WaffleFootprintEditor.open({library: [], commit: record}); });
    const editor = page.locator("dialog.fe-dialog[open]");
    const ink = () => page.evaluate(() => { const c = fe.dialog.querySelector(".fe-canvas"), d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < d.length; i += 4) n += d[i] * 3 + d[i + 1] * 5 + d[i + 2] * 7; return n; });
    await page.evaluate(() => fe.change(() => { fe.draft.footprint.pads.push({number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect"}, {number: "1", x: 3, y: 0, w: 1, h: 1, shape: "rect"}); }));
    const shown = await ink();
    await editor.getByRole("button", {name: "Hide markers", exact: true}).click();
    const hidden = await ink();
    assert.notEqual(hidden, shown, "Hide markers repaints the canvas without them");
    await editor.getByRole("button", {name: "Show markers", exact: true}).click();
    assert.notEqual(await ink(), hidden, "Show markers brings them back");
    await editor.getByRole("button", {name: "Hide markers", exact: true}).waitFor();
    await page.evaluate(() => fe.dialog.close());

    // The unsaved mark: "Save •" while there are unsaved changes, "Save" when clean, in all four forms.
    const forms = [["Footprint editor", false], ["Footprint editor", true], ["Symbol editor", false], ["Symbol editor", true]];
    const open = (editorName, asTab) => page.evaluate(({editorName, asTab}) => {
      const E = editorName === "Footprint editor" ? WaffleFootprintEditor : WaffleSymbolEditor;
      window.ed = E.open({asTab, library: WaffleNavHost.project().library, commit: record, reopenWizard: d => commits.push({reopened: d.name})});
      return true;
    }, {editorName, asTab});
    const touch = () => page.evaluate(() => ed.change(() => { (ed.meta || ed.draft).value = "Changed " + Math.random(); }));
    const saveLabel = () => page.evaluate(() => [...ed.dialog.querySelectorAll("button")].find(b => /^Save( •)?$/.test(b.textContent)).textContent);
    const isOpen = () => page.evaluate(() => ed.dialog.isConnected && ed.dialog.open);
    for (const [editorName, asTab] of forms) {
      await open(editorName, asTab);
      assert.equal(await saveLabel(), "Save", `${editorName}${asTab ? " tab" : ""}: clean shows no mark`);
      if (asTab && editorName === "Symbol editor") {
        const field = page.locator(".se-dialog").getByRole("textbox", {name: "Name", exact: true});
        await field.fill("Renamed symbol");
        await field.blur();
        assert.deepEqual(await page.evaluate(async () => (await WaffleLazy.need("WaffleUpdate")).lockForRestart()),
          {unsaved: "“Renamed symbol”"}, "Install update names the edited symbol");
      } else await touch();
      assert.equal(await saveLabel(), "Save •", `${editorName}${asTab ? " tab" : ""}: unsaved changes show the mark`);
      await page.evaluate(() => ed.dialog.close());
    }

    // Every way out: clean leaves at once; dirty asks once, Cancel keeps the editor, Don't save leaves.
    const ways = {
      "Cancel": async () => page.locator("dialog[open].shell-dialog:is(.fe-dialog,.se-dialog)").getByRole("button", {name: "Cancel", exact: true}).click(),
      "Escape": async () => { await page.evaluate(() => ed.dialog.querySelector("canvas").focus()); await page.keyboard.press("Escape"); },
      "tab ×": async () => page.evaluate(() => document.querySelector(".document-tab[data-view^=\"" + (window.ed.dialog.classList.contains("fe-dialog") ? "footprint" : "symbol") + "-editor\"] .view-tab-close").click()),
      "project switch": async () => page.evaluate(() => { window.tx = WaffleLeaveProject.begin(WaffleNavHost, {settled: true}); window.leaving = tx.ask(); })
    };
    const plans = [
      ["Footprint editor", false, ["Cancel", "Escape"]], // a dialog editor is modal: no project switch asks it, as on main
      ["Symbol editor", false, ["Cancel", "Escape"]],
      ["Footprint editor", true, ["tab ×", "Escape", "project switch"]],
      ["Symbol editor", true, ["tab ×", "Escape", "project switch"]]
    ];
    for (const [editorName, asTab, how] of plans) for (const way of how) {
      const what = `${editorName}${asTab ? " tab" : ""}, ${way}`;
      // Clean: no question; the editor goes (a project switch lets it go).
      await open(editorName, asTab);
      await ways[way]();
      await page.waitForTimeout(80);
      assert.equal(await asked(), 0, `${what}: a clean editor does not ask`);
      if (way === "project switch") { assert.equal(await page.evaluate(() => leaving), true, `${what}: a clean editor lets the switch go`); await page.evaluate(() => { tx.cancel(); ed.dialog.close(); }); }
      else assert.equal(await isOpen(), false, `${what}: a clean editor closes`);
      // Dirty: one question; Cancel keeps the editor and its change.
      await open(editorName, asTab); await touch();
      await ways[way]();
      await question.waitFor();
      assert.equal(await asked(), 1, `${what}: one question`);
      assert.match(await question.locator("h2").textContent(), /^Save changes to “.+” before closing\?$/);
      await answer("Cancel");
      if (way === "project switch") assert.equal(await page.evaluate(() => { tx.cancel(); return leaving; }), false, `${what}: Cancel keeps the project`);
      assert.equal(await page.evaluate(() => ed.dialog.open && ed.dialog.unsaved()), true, `${what}: Cancel keeps the editor and its change`);
      // Dirty again: Don't save lets it go, without a second question.
      await ways[way]();
      await question.waitFor();
      await answer("Don’t save");
      await page.waitForTimeout(80);
      assert.equal(await asked(), 0, `${what}: no second question`);
      if (way === "project switch") { assert.equal(await page.evaluate(() => leaving), true, `${what}: Don't save lets the switch go`); await page.evaluate(() => { tx.cancel(); ed.dialog.close(); }); }
      else assert.equal(await isOpen(), false, `${what}: Don't save closes the editor`);
      assert.deepEqual(await commits(), [], `${what}: nothing was saved`);
    }

    // Re-open in IPC wizard… on a wizard footprint: clean goes at once; dirty asks first, and Save saves before it goes.
    const wizardDef = await page.evaluate(() => { const d = WaffleFootprintWizard.generate(WaffleFootprintWizard.defaults("gullwing", "SOIC-8")); d.id = Waffle.id(); return d; });
    for (const dirty of [false, true]) {
      await page.evaluate(def => { window.ed = WaffleFootprintEditor.open({def, library: [], commit: record, reopenWizard: d => commits.push({reopened: d.name})}); }, wizardDef);
      if (dirty) await touch();
      await page.locator("dialog.fe-dialog[open]").getByRole("button", {name: "Re-open in IPC wizard…", exact: true}).click();
      if (dirty) { await question.waitFor(); assert.equal(await asked(), 1); await answer("Save"); }
      await page.waitForFunction(() => !ed.dialog.open);
      const done = await commits();
      assert.deepEqual(done.map(c => c.reopened ? "reopened" : "saved"), dirty ? ["saved", "reopened"] : ["reopened"], `Re-open in IPC wizard… ${dirty ? "after Save" : "clean"}`);
      await page.evaluate(() => document.querySelector("dialog.fw-dialog[open]")?.close());
    }
    // Save Footprint first. Resolving a conflict must keep both tabs' independent changes.
    await page.evaluate(() => {
      const h = WaffleNavHost, ctx = {currentProject: h.project, edit: h.edit, info: h.info};
      const def = Waffle.clone(h.project().library.find(d => d.symbol && d.footprint));
      window.step = "ISO-10303-21;\nHEADER;ENDSEC;DATA;ENDSEC;END-ISO-10303-21;\n";
      def.footprint.model3d = {file: "r.step", stepText: step};
      WaffleLibrary.commitDef(ctx, def);
      window.savedPart = () => h.project().library.find(d => d.id === def.id);
      window.ed = WaffleLibrary.openSymbolEditor(ctx, def, {asTab: true});
      window.fe = WaffleLibrary.openFootprintEditor(ctx, def, {asTab: true});
      ed.change(() => { ed.meta.value = "First draft"; ed.meta.description = "Symbol edit"; });
      fe.change(() => { fe.draft.value = "Saved value"; fe.draft.footprint.name = "Footprint edit"; });
    });
    assert.equal(await page.evaluate(() => fe.draft.footprint.model3d.stepText === step && WaffleLibraryStore.hoisted(savedPart())), true);
    const save = selector => page.locator(selector).getByRole("button", {name: "Save •", exact: true}).click();
    await save(".fe-dialog");
    await page.locator('.document-tab[data-view^="symbol-editor:"]').click();
    await save(".se-dialog");
    assert.equal(await page.evaluate(() => ed.dialog.open && ed.dialog.unsaved() && ed.meta.value === "First draft" &&
      savedPart().value === "Saved value"), true, "a conflicting save keeps both values");
    assert.match(await page.locator(".se-dialog .fe-hint.bad").textContent(), /value.*changed elsewhere/);
    await page.evaluate(() => ed.change(() => { ed.meta.value = savedPart().value; }));
    await save(".se-dialog");
    assert.deepEqual(await page.evaluate(() => [ed.dialog.open, savedPart().value, savedPart().description, savedPart().footprint.name]),
      [false, "Saved value", "Symbol edit", "Footprint edit"]);
    assert.equal(await page.evaluate(() => WaffleLibraryStore.stepTextOf(WaffleNavHost.project(), savedPart().footprint.model3d) === step), true);
    assert.deepEqual(errors, []);
    console.log("PASS library editors: commits, unsaved marks, close prompts and concurrent edits to one component");
  } finally { await page.close(); }
};

if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  (async () => {
    const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
    try { await module.exports(browser); } finally { await browser.close(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
