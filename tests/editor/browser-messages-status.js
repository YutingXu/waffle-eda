"use strict";
// Browser regression test for Issue #263:
// 1. In a narrow right-docked Messages panel (1280x720), a failed check's status wraps cleanly
//    instead of clipping mid-word at the panel edge.
// 2. After workers recover and the board is edited (so Online DRC succeeds), the stale failed
//    Manual DRC status is replaced by "Run DRC to check this revision.".
// 3. In a small window the notice above Problems, however much it says, leaves the list its room, and is read to its
//    end by keyboard.
// Run: node tests/editor/browser-messages-status.js
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

async function run(browser) {
  const page = await browser.newPage({viewport: {width: 1280, height: 720}});
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  try {
    await page.addInitScript(() => {
      const Real = window.Worker;
      window.Worker = function () { throw new DOMException("blocked", "SecurityError"); };
      window.Worker.prototype = Real.prototype;
      window.allowWorkers = () => { window.Worker = Real; };
    });
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => globalThis.WaffleNavHost?.doc()?.kind === "pcb");

    // Run Manual DRC while workers are blocked (Messages opens docked on the right at its default narrow width).
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleDRCView", "WaffleMessages", "WaffleEditorWorkflows"]);
      await WaffleNavHost.act("drc");
    });

    await page.waitForFunction(() =>
      document.querySelector(".msg-panel .msg-empty .ui-empty")?.textContent.includes("Could not run the design rule check")
    );

    const narrow = await page.evaluate(() => {
      const panel = document.querySelector(".msg-panel");
      const grid = panel.querySelector(".msg-grid");
      const td = panel.querySelector("tr.msg-empty td");
      const box = td.querySelector(".ui-empty");
      const cs = getComputedStyle(td);
      const gridRect = grid.getBoundingClientRect();
      const boxRect = box.getBoundingClientRect();
      return {
        width: panel.clientWidth,
        isList: panel.classList.contains("msg-list"),
        label: grid.getAttribute("aria-label"), quiet: grid.hasAttribute("data-no-cut-tooltip"),
        text: box.textContent,
        whiteSpace: cs.whiteSpace,
        tdOverflow: td.scrollWidth - td.clientWidth,
        boxOverflow: box.scrollWidth - box.clientWidth,
        rightOverflow: boxRect.right - gridRect.right,
        height: boxRect.height
      };
    });
    assert.ok(narrow.isList, "narrow right-docked Messages panel is in list mode: " + JSON.stringify(narrow));
    assert.equal(narrow.label, "Message list", "the Messages grid keeps its accessible name");
    assert.ok(narrow.quiet, "the Messages grid keeps cut text quiet (no hover pop-ups)");
    assert.match(narrow.text, /Could not run the design rule check\. (?:Design rule checks stopped working\. )?The board worker could not start\./);
    assert.equal(narrow.whiteSpace, "normal", "empty/status cell wraps text");
    assert.ok(narrow.tdOverflow <= 1 && narrow.boxOverflow <= 1 && narrow.rightOverflow <= 1,
      "failed status text is not clipped horizontally: " + JSON.stringify(narrow));
    assert.ok(narrow.height > 24, "long status text wraps onto multiple lines in the narrow panel: " + JSON.stringify(narrow));

    // Fault 2: allow workers again and edit the board; Online DRC recovers and Messages clears the stale failure.
    await page.evaluate(() => {
      window.allowWorkers();
      for (const {key} of WaffleFaults.failed()) WaffleFaults.retry(key); // Try again, for a check that gave up meanwhile
      const h = WaffleNavHost, track = h.doc().items.find(i => i.kind === "track");
      h.edit(() => { track.width = +(track.width + 0.01).toFixed(3); });
    });

    await page.waitForFunction(() =>
      WaffleDRCView.status() === null &&
      document.querySelector(".msg-panel .msg-empty .ui-empty")?.textContent === "Run DRC to check this revision."
    );
    const recoveredFoot = await page.locator(".msg-panel .msg-foot").innerText();
    assert.match(recoveredFoot, /Run DRC to check this revision\./);
    assert.doesNotMatch(recoveredFoot, /Could not run the design rule check/);

    // Both notes: parts not checked in 3D (told by an engine of the test) and limits that are not the board's own.
    await page.setViewportSize({width: 770, height: 500});
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleFabProfiles", ...WaffleLazy.forAction("dfm-check", "pcb") || []]);
      const h = WaffleNavHost, F = WaffleFabProfiles;
      WaffleChecks.engine({id: "test-3d", domain: "layout", unchecked: () => ({text: WaffleI18n.plural(3, "part") + " not fully checked in 3D: run DRC for details", busy: false})});
      h.edit(() => F.record(h.doc(), F.list().find(p => p.name === "PCBWay Standard"), []));
      h.act("dfm-check");
    });
    await page.waitForFunction(() => document.getElementById("status").textContent.startsWith("DFM: "));
    await page.locator(".msg-panel").getByRole("button", {name: "Fab sign-off", exact: true}).click();
    await page.waitForFunction(() => /not fully checked in 3D[^]*no DFM limits for PCBWay Standard/.test(document.querySelector(".msg-notice").textContent));
    for (const font of ["12", "14"]) {
      const room = await page.evaluate(async font => {
        document.documentElement.setAttribute("data-ui-font", font);
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const panel = document.querySelector(".msg-panel"), high = s => panel.querySelector(s).getBoundingClientRect().height, notice = panel.querySelector(".msg-notice");
        return {row: high("tr[data-no]"), list: high(".msg-grid"), panel: panel.clientHeight, content: panel.scrollHeight, stop: notice.tabIndex};
      }, font);
      assert.ok(room.list > room.row && room.content <= room.panel, "a whole problem shows below the notice: " + JSON.stringify(room));
      assert.equal(room.stop, 0, "a notice that scrolls is a keyboard stop");
    }
    await page.locator(".msg-notice").focus();
    await page.keyboard.press("End");
    await page.waitForFunction(() => {const n = document.querySelector(".msg-notice"); return n.scrollTop > 0 && n.scrollTop + n.clientHeight >= n.scrollHeight - 1;});
    assert.deepEqual(errors, []);
    console.log("PASS browser-messages-status: narrow panel wraps failed status and clears it after recovery; the notice leaves the list its room");
  } finally {
    await page.close();
  }
}

module.exports = run;
if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => ({...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"}), args: ["--allow-file-access-from-files"]}),
    run,
    e => { console.error(e); process.exitCode = 1; }
  );
}
