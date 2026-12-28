"use strict";
// Live refill from disk (file://) in installed Chrome without --allow-file-access-from-files.
// Chrome refuses importScripts() in a file:// worker, so WaffleWorkerPool.start() starts the
// refill and design workers from their packaged source text instead.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const INDEX = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;

async function run(browser) {
  const page = await browser.newPage({viewport: {width: 1400, height: 900}});
  page.setDefaultTimeout(20000);
  const pageErrors = [];
  page.on("pageerror", e => pageErrors.push(e.message));
  await page.addInitScript(() => {
    localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.startPage": "never"}}));
  });
  try {
    await page.goto(INDEX);
    await page.waitForFunction(() => Boolean(globalThis.WaffleNavHost?.project?.()));
    const result = await page.evaluate(async () => {
      const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
      await WaffleLazy.need(["WaffleRules", "WafflePolygonPour"]);
      const P = WafflePolygonPour, H = WaffleNavHost;
      const p = Waffle.project("Disk"), d = p.documents.find(x => x.kind === "pcb");
      d.outline = [[0, 0], [40, 0], [40, 25], [0, 25]];
      d.items = Array.from({length: 8}, (_, k) => ({id: "v" + k, kind: "via", x: 4 + k * 4, y: 10, net: k % 2 ? "SIG" : "GND", diameter: .6, drill: .3, layer: "Multi"}));
      d.items.push(P.make([[1, 1], [39, 1], [39, 24], [1, 24]], {id: "pour", net: "GND", layer: "Top"}));
      P.apply(d, new Map(p.library.map(x => [x.id, x])), {});
      await H.replaceProject(p, {force: true, dirty: false});
      const b = H.project().documents.find(x => x.kind === "pcb");
      await H.selectDocument(b.id);
      const settle = async (label, ms = 10000) => {
        const t = performance.now();
        while ((P.live.busy || P.stale(b, H.defs()).length) && performance.now() - t < ms) await wait(20);
        return {label, stale: P.stale(b, H.defs()).length, notice: Boolean(document.querySelector(".fault-notice"))};
      };
      const move = () => H.edit(() => { b.items[1].x += .3; });
      const steps = [];
      steps.push(await settle("opened"));
      move();
      steps.push(await settle("edit"));
      const transportAfterEdit = P.live.last?.transport?.mode || null;
      move();
      await P.repour(b, H.defs(), {project: H.project()}, fn => H.edit(fn), () => {});
      steps.push(await settle("repour"));
      move();
      steps.push(await settle("edit after repour"));
      const exact = JSON.stringify(b.pcbDrawing.pours) === JSON.stringify(P.repourAll(b, H.defs(), {project: H.project(), reuse: false}).regions);
      // Confirm this Chrome really refuses a bare file:// script worker without --allow-file-access-from-files.
      const scriptRefused = await new Promise(resolve => {
        const w = WaffleWorkerPool.script("packages/pcb-pours/live-pour-worker.js");
        let done = false;
        const end = v => { if (done) return; done = true; w.terminate(); resolve(v); };
        w.onerror = e => { e.preventDefault?.(); end(true); };
        setTimeout(() => end(false), 1500);
      });
      return {
        protocol: location.protocol,
        steps,
        transportAfterEdit,
        exact,
        scriptRefused,
        failed: globalThis.WaffleFaults?.failed?.().map(f => f.id) || [],
        notice: document.querySelector(".fault-notice")?.innerText || null
      };
    });
    assert.deepEqual(pageErrors, [], "no uncaught page errors");
    assert.equal(result.protocol, "file:");
    assert.equal(result.scriptRefused, true, "Chrome without --allow-file-access-from-files refuses bare script workers from disk");
    for (const s of result.steps) {
      assert.equal(s.stale, 0, s.label + ": pours are current");
      assert.equal(s.notice, false, s.label + ": no fault notice");
    }
    assert.ok(result.transportAfterEdit, "live refill ran in the packaged worker: " + JSON.stringify(result));
    assert.equal(result.exact, true, "poured copper matches a full repour");
    assert.deepEqual(result.failed, [], "no service failed");
    assert.equal(result.notice, null);
    console.log("PASS browser-disk-refill: live refill and Repour All work from disk in Chrome (" + result.transportAfterEdit + ")");
  } finally {
    await page.close();
  }
}

module.exports = run;
if (require.main === module) {
  (async () => {
    let chromium;
    try { ({chromium} = require("../support/playwright.cjs")); }
    catch { console.log("SKIP browser-disk-refill: playwright-core is unavailable"); return; }
    let browser;
    try { browser = await chromium.launch({channel: "chrome", headless: true}); }
    catch (e) { console.log("SKIP browser-disk-refill: installed Chrome is unavailable (" + String(e.message || e).split("\n")[0] + ")"); return; }
    try { await run(browser); } finally { await browser.close(); }
  })().catch(e => { console.error(e); process.exitCode = 1; });
}
