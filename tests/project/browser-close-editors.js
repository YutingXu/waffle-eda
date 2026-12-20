"use strict";
// The native close entry points over the page's real bridge. Only the host transport is simulated.
const assert = require("node:assert/strict"), path = require("node:path"), {pathToFileURL} = require("node:url");

module.exports = async function closeEditors(browser) {
  for (const transport of ["WKWebView", "GTK", "WebView2"]) {
    const page = await browser.newPage({reducedMotion: "reduce"}), errors = [];
    page.setDefaultTimeout(7000);
    page.on("pageerror", error => errors.push(error.message));
    try {
      await page.goto(pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href);
      await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
      await page.locator("#doc-name", {hasText: "Sensor board"}).waitFor();
      await page.evaluate(async transport => {
        await WaffleLazy.need(["WaffleLibrary", "WaffleUIKit", "WaffleDocViews", "WaffleDocTabs", "WaffleRules"]);
        const postMessage = text => {
          const packet = JSON.parse(text);
          if (packet.action === "dirty") window.lastDirty = packet;
          if (packet.action === "foreignCloseReviewed") window.finishClose(packet.approved);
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
        const prompt = page.locator("dialog." + cls + "[open]");
        await prompt.getByRole("button", {name, exact: true}).click();
        await prompt.waitFor({state: "detached"});
      };
      const start = () => page.evaluate(() => { window.closing = quit(); });
      const result = () => page.evaluate(() => closing);
      for (const kind of ["Symbol", "Footprint", "Rules"]) {
        const what = transport + " " + kind;
        await page.evaluate(async kind => {
          const h = WaffleNavHost;
          window.allowCommit = false;
          if (kind === "Rules") {
            window.tab = await WaffleRules.open({project:h.project(), doc:h.doc(), defs:h.defs(), info:h.info,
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
  console.log("PASS native close review for Symbol, Footprint and Rules tabs");
};

if (require.main === module) (async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ?
    {executablePath: process.env.CHROME} : {channel:"chrome"});
  try { await module.exports(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
