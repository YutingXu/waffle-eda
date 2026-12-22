"use strict";
// The native close entry points over the page's real bridge. Only the host transport is simulated.
const assert = require("node:assert/strict"), path = require("node:path"), fs = require("node:fs");
const serveApp = require("../support/browser-app-server.cjs");

module.exports = async function closeEditors(browser) {
  const app = await serveApp();
  try {
    for (const transport of ["WKWebView", "GTK", "WebView2"]) await check(transport);
    await check("WKWebView", true);
  } finally { await app.close(); }
  console.log("PASS native close review for Symbol, Footprint and Rules tabs, including parked projects");

  async function check(transport, multiple = false) {
    const page = await browser.newPage({reducedMotion: "reduce"}), errors = [];
    page.setDefaultTimeout(7000);
    page.on("pageerror", error => errors.push(error.message));
    try {
      await page.goto(app.url);
      await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
      await page.locator("#doc-name", {hasText: "Sensor board"}).waitFor();
      await page.evaluate(async transport => {
        await WaffleLazy.need(["WaffleLibrary", "WaffleUIKit", "WaffleDocViews", "WaffleDocTabs", "WaffleRulesEditor"]);
        const postMessage = text => {
          const packet = JSON.parse(text);
          if (packet.action === "dirty") window.lastDirty = packet;
          if (packet.action === "foreignCloseReviewed") window.finishClose(packet.approved);
          if (packet.action === "chooseProjectFolder") {
            window.chosenFor = packet.name;
            __waffleReceive(packet.id, window.destination || null);
          }
          if (packet.action === "importSaveChoice") __waffleReceive(packet.id, "cancel");
        };
        if (transport === "WKWebView") window.webkit = {messageHandlers: {atriumHost: {postMessage}}};
        if (transport === "GTK") window.__waffleTopFramePost = postMessage;
        if (transport === "WebView2") window.chrome.webview = {postMessage, addEventListener(_, fn) { window.fromHost = fn; }};
        window.quit = () => {
          if (transport === "WKWebView") return __waffleReviewClose("", false);
          return new Promise(resolve => {
            window.finishClose = resolve;
            if (transport === "GTK") __waffleReviewClose("", true);
            else fromHost({data: {command: "review-foreign-close", importId: ""}});
          });
        };
      }, transport);
      await page.addScriptTag({path: path.resolve(__dirname, "../../native/bridge.js")});
      await page.evaluate(() => WaffleNavHost.syncHostDirty());
      const answer = async (name, cls = "doc-tabs-dialog") => {
        const prompt = page.locator("dialog." + cls + "[open]"), current = await prompt.elementHandle();
        await prompt.getByRole("button", {name, exact: true}).click();
        await current.waitForElementState("hidden"); // the next tab can already be asking
      };
      const start = () => page.evaluate(() => { window.closing = quit(); });
      const result = async () => {
        await page.evaluate(() => { window.reviewed = false; closing.then(() => { window.reviewed = true; }); });
        await page.waitForFunction(() => reviewed);
        return page.evaluate(() => closing);
      };
      if (multiple) {
        await parkedProjects(page, answer, start, result);
        assert.deepEqual(errors, []);
        return;
      }
      for (const kind of ["Symbol", "Footprint", "Rules"]) {
        const what = transport + " " + kind;
        await page.evaluate(async kind => {
          const h = WaffleNavHost;
          window.allowCommit = false;
          if (kind === "Rules") {
            window.tab = await WaffleRulesEditor.open({project:h.project(), doc:h.doc(), defs:h.defs(), info:h.info,
              edit:(...args) => allowCommit && h.edit(...args), section:"checks"});
            tab.querySelector(".rules-checks-table input:not([disabled])").click();
          } else {
            const ed = window["Waffle" + kind + "Editor"].open({asTab:true, library:h.project().library,
              def:h.project().library.find(d => d.symbol && d.footprint), commit:() => allowCommit});
            window.tab = ed.dialog;
            ed.change(() => { (ed.meta || ed.draft).value = "New value"; });
          }
          WaffleDocViews.showCanvas();
        }, kind);
        assert.deepEqual(await page.evaluate(() => [WaffleNavHost.hasAnyDirty(), lastDirty.dirty, lastDirty.editors]),
          [false, true, true], what + " alone marks the window edited");
        await start();
        await answer("Cancel");
        assert.equal(await result(), false, what + " Cancel vetoes quit");
        assert.equal(await page.evaluate(() => tab.open && tab.unsaved() && lastDirty.dirty), true);
        await page.evaluate(() => { window.closing = __waffleSaveForClose(); });
        await answer("Save");
        assert.equal(await result(), false, what + " a refused commit prevents close");
        assert.equal(await page.evaluate(() => tab.open && tab.unsaved() && lastDirty.dirty), true);
        await start();
        await answer("Don’t save");
        assert.equal(await result(), true, what + " explicit discard allows quit");
        // A second window can cancel quit. An earlier discard must not suppress the next question.
        await page.evaluate(() => { window.allowCommit = true; });
        if (kind === "Rules") {
          assert.equal(await page.evaluate(async () => (await WaffleLazy.need("WaffleUpdate")).holder()), "“Rules and constraints”");
          await page.evaluate(() => { window.closing = WaffleNavHost.replaceProject(Waffle.project("Other", WaffleParts.catalogue), {force:true}); });
          await answer("Cancel");
          assert.equal(await result(), false, "Rules vetoes a project switch");
          // A later edit invalidates the first discard, even during the project prompt.
          await page.evaluate(() => WaffleNavHost.markUnsaved());
          await start();
          await answer("Don’t save");
          await page.locator("dialog.close-project-dialog[open]").waitFor();
          await page.evaluate(() => tab.querySelectorAll(".rules-checks-table input:not([disabled])")[1].click());
          await answer("Don’t save", "close-project-dialog");
          await answer("Save");
          await answer("Cancel", "close-project-dialog");
          assert.equal(await result(), false, "applying Rules invalidates the earlier project discard");
          assert.equal(await page.evaluate(() => WaffleNavHost.isDirty() && lastDirty.dirty && !lastDirty.editors), true);
        } else {
          await start();
          await answer("Save");
          assert.equal(await result(), true, what + " successful commit allows close");
          await page.waitForFunction(() => !lastDirty.dirty);
        }
      }
      assert.deepEqual(errors, []);
    } finally { await page.close(); }
  }
};

async function parkedProjects(page, answer, start, result) {
  await page.evaluate(async () => {
    const h = WaffleNavHost;
    await WaffleLazy.need("WaffleBrowserProject");
    window.owner = h.activeSession();
    await h.openProject(Waffle.project("Parked", WaffleParts.catalogue));
    window.parked = h.activeSession();
    await h.activateProject(owner.id);
    window.editSymbol = () => {
      const ed = WaffleLibraryPanelUI.openSymbolEditor({currentProject:h.project, edit:h.edit, info:h.info},
        owner.project.library.find(d => d.symbol && d.footprint), {asTab:true});
      window.tab = ed.dialog;
      window.draftValue = ed.meta.value + " edited";
      ed.change(() => { ed.meta.value = draftValue; });
    };
    editSymbol();
  });
  const retained = () => page.evaluate(() => WaffleNavHost.activeSession() === owner && tab.open && tab.isConnected &&
    tab.unsaved() && tab.editor.meta.value === draftValue && lastDirty.editors);
  // Save needs the parked project's journal, but visiting it must not ask about the same
  // draft twice or close the tab before the save panel (or another window) can cancel.
  for (const save of [false, true]) {
    if (save) await page.evaluate(() => { window.destination = WaffleBrowserProject.create("Parked.waffle", new Map(), {temporary:false}); });
    await start();
    await answer("Don’t save");
    await answer("Save", "close-project-dialog");
    assert.equal(await result(), save);
    assert.equal(await page.evaluate(() => chosenFor), "Parked.waffle");
    assert.equal(await page.evaluate(() => parked.isDirty()), !save);
    assert.equal(await retained(), true, "the same draft survives the parked project's save panel");
  }
  await start();
  await answer("Cancel");
  assert.equal(await result(), false, "a peer cancel leaves the draft available for a new quit");
  // Two tabs started with the same component. Both saves must survive reopening the folder.
  await page.evaluate(() => {
    const h = WaffleNavHost;
    const fp = WaffleLibraryPanelUI.openFootprintEditor({currentProject:h.project, edit:h.edit, info:h.info},
      owner.project.library.find(d => d.symbol && d.footprint), {asTab:true});
    fp.change(() => { fp.draft.footprint.name = "Renamed 0603"; });
    window.destination = WaffleBrowserProject.create("Sensor interface.waffle", new Map(), {temporary:false});
  });
  await start();
  await answer("Save");
  await answer("Save");
  await answer("Save", "close-project-dialog");
  assert.equal(await result(), true);
  assert.equal(await page.evaluate(() => !tab.open && !owner.isDirty() &&
    owner.project.library.some(d => d.value === draftValue && d.footprint?.name === "Renamed 0603") &&
    !parked.project.library.some(d => d.value === draftValue)), true, "both edits saved only into their own project");

  // A parked import can be reviewed without switching projects. Save still needs its journal.
  const source = fs.readFileSync(path.join(__dirname, "../fixtures/import/demo.kicad_pcb"), "utf8");
  assert.equal(await page.evaluate(text => WaffleNavHost.openFiles([new File([text], "ParkedBoard.kicad_pcb")]), source), true);
  await page.evaluate(async () => {
    const h = WaffleNavHost;
    window.importId = h.importSession().id;
    await h.activateProject(owner.id);
    editSymbol();
  });
  for (const choice of ["Cancel", "Save", "Don’t save"]) {
    await page.evaluate(() => { window.closing = __waffleReviewClose(importId, false, true); });
    await answer("Don’t save");
    await answer(choice, "foreign-import-close");
    assert.equal(await result(), choice === "Don’t save", "an imported project's Save can also be cancelled");
    if (choice === "Don’t save") {
      assert.equal(await page.evaluate(() => __waffleFinishForeignClose(importId, false)), true);
      assert.equal(await page.evaluate(async () => (await WaffleFolderDrafts.storage.list("foreign-import-v1"))
        .some(head => head.writer === importId)), true, "peer cancel keeps the import's recovery copy");
    }
    assert.equal(await retained(), true, "the owner's editor survives import review");
  }
}

if (require.main === module) (async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ?
    {executablePath: process.env.CHROME} : {channel:"chrome"});
  try { await module.exports(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
