"use strict";
// Closing a project releases it (issue #119). The demo is opened, its board and each schematic are shown so
// the lazy checks, markers, pours and the design worker have all seen it, and the project is closed. After a
// forced collection the project and its board must be gone: a cache that still points at either keeps every
// derived structure of a large board alive (several hundred megabytes on a 70,000-item board).
// Run with NODE_PATH for Playwright Core; CHROME names a Chrome executable.
const assert = require("node:assert/strict"), path = require("node:path"), {pathToFileURL} = require("node:url");
const {chromium} = require("../support/playwright.cjs");
const url = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;

async function run() {
  const executablePath = process.env.CHROME || undefined;
  const browser = await chromium.launch({headless: true, ...(executablePath ? {executablePath} : {channel: "chrome"})});
  try {
    const page = await browser.newPage({viewport: {width: 1400, height: 900}, reducedMotion: "reduce"});
    const errors = []; page.on("pageerror", e => errors.push(e.message)); page.setDefaultTimeout(20000);
    await page.goto(url);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText: "Sensor board"}).waitFor();
    // Show every document once, the board last, and let the idle checks settle on each.
    const kinds = await page.evaluate(async () => {
      const project = WaffleNavHost.project(), seen = [];
      const board = project.documents.find(d => d.kind === "pcb");
      for (const d of [...project.documents.filter(d => d !== board), board]) {
        await WaffleNavHost.selectDocument(d.id);
        await new Promise(resolve => setTimeout(resolve, 1500));
        seen.push(d.kind);
      }
      // Parts selected and deselected (no edit): Properties and the answers kept for it (the placement
      // roles, the panel's position in the journal) have been built for this board.
      try { await WaffleLazy.need(["WaffleSupportPlace", "WaffleEditSummary"].filter(n => WaffleLazy.modules().includes(n))); } catch {}
      for (const part of board.items.filter(i => i.kind === "part").slice(0, 4)) { WaffleNavHost.select([part.id]); await new Promise(resolve => setTimeout(resolve, 200)); }
      // A via, a track and nothing, twice over: Properties keeps a form for each kind and the board's overview.
      for (let k = 0; k < 2; k++) for (const kind of ["via", "track", null]) { const o = kind && board.items.find(i => i.kind === kind); WaffleNavHost.select(o ? [o.id] : []); await new Promise(resolve => setTimeout(resolve, 150)); }
      WaffleNavHost.select([]); await new Promise(resolve => setTimeout(resolve, 300));
      globalThis.__closed = {project: new WeakRef(project), board: new WeakRef(board), name: project.name};
      return seen;
    });
    assert.ok(kinds.includes("pcb") && kinds.includes("schematic"), "the demo has a board and a schematic");
    await page.waitForTimeout(3000);
    await page.locator('[data-action="close-project"]').first().evaluate(button => button.click());
    await page.waitForFunction(() => WaffleNavHost.project().name !== __closed.name);
    await page.waitForTimeout(3000);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("HeapProfiler.enable");
    let held;
    for (let attempt = 0; attempt < 5; attempt++) {
      await cdp.send("HeapProfiler.collectGarbage");
      held = await page.evaluate(() => ({project: !!__closed.project.deref(), board: !!__closed.board.deref()}));
      if (!held.project && !held.board) break;
      await page.waitForTimeout(1000);
    }
    assert.deepEqual(held, {project: false, board: false}, "a closed project and its board are collected");
    assert.deepEqual(errors, []);
    console.log("PASS browser-close-releases-project: the closed demo project and its board were collected");
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exit(1); });
