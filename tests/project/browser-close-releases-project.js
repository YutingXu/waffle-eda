"use strict";
// Closing a project releases it (issue #119). The demo is opened, its board and each schematic are shown so
// the lazy checks, markers, pours and the design worker have all seen it, and the project is closed. After a
// forced collection the project and its board must be gone: a cache that still points at either keeps every
// derived structure of a large board alive (several hundred megabytes on a 70,000-item board).
// The board is also shown in 3D before the close: a closed 3D view keeps its board's build a minute, but
// not the board of a closed project. Then the same for a 1,600-item benchmark board (tests/pcb/dense-board.js)
// with nets, checked by DRC so its markers are drawn, with Properties shown for it: the project, the board
// and a sample of its objects must all be collected once it is closed.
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
      try { await WaffleLazy.need(["WaffleSupportPlaceUI", "WaffleEditSummary"].filter(n => WaffleLazy.modules().includes(n))); } catch {}
      for (const part of board.items.filter(i => i.kind === "part").slice(0, 4)) { WaffleNavHost.select([part.id]); await new Promise(resolve => setTimeout(resolve, 200)); }
      // A via, a track and nothing, twice over: Properties keeps a form for each kind and the board's overview.
      for (let k = 0; k < 2; k++) for (const kind of ["via", "track", null]) { const o = kind && board.items.find(i => i.kind === kind); WaffleNavHost.select(o ? [o.id] : []); await new Promise(resolve => setTimeout(resolve, 150)); }
      // Drawn objects join the board (as derived data: the project stays clean). Parts, graphics, a polygon and
      // a text, each kind twice over: a form of each kind has served a second object, with the links of the
      // parts on the sheets, the roles, and the nets offered under a net field read from what is kept for the board.
      try { await WaffleLazy.need(["WafflePCBText", "WafflePCBTextInspector", "WaffleSchObjectInspector"].filter(n => WaffleLazy.modules().includes(n))); } catch {}
      const net = board.items.find(i => i.net)?.net || "", square = (x, y) => [[x, y], [x + 1, y], [x + 1, y + 1], [x, y + 1]];
      const drawn = [{id: "rel-g1", kind: "graphic", layer: "Top", width: .15, points: [[2, 20], [4, 20]], net}, {id: "rel-g2", kind: "graphic", layer: "Silk", width: .15, points: square(6, 20), fill: true, closed: true},
        {id: "rel-q1", kind: "polygon", layer: "Top", cutout: true, closed: true, points: square(8, 20)}, {id: "rel-q2", kind: "polygon", layer: "Bottom", cutout: true, closed: true, points: square(10, 20)},
        {id: "rel-x1", kind: "label", layer: "Silk", x: 12, y: 20, text: "One", size: 1, width: .15}, {id: "rel-x2", kind: "label", layer: "Silk", x: 12, y: 22, text: "Two", size: 1, width: .15}];
      WaffleNavHost.derive(() => { board.items.push(...drawn); }, {touched: drawn});
      const shown = [...board.items.filter(i => i.kind === "part").slice(0, 4).map(i => i.id), ...drawn.map(i => i.id)];
      for (let k = 0; k < 2; k++) for (const id of shown) {
        WaffleNavHost.select([id]); WaffleNavHost.flushChrome?.();
        document.querySelector('#inspector input[aria-label="Net"]')?.dispatchEvent(new FocusEvent("focus"));
        await new Promise(resolve => setTimeout(resolve, 120));
      }
      WaffleNavHost.select([]); await new Promise(resolve => setTimeout(resolve, 300));
      globalThis.__closed = {project: new WeakRef(project), board: new WeakRef(board), items: [], name: project.name};
      return seen;
    });
    assert.ok(kinds.includes("pcb") && kinds.includes("schematic"), "the demo has a board and a schematic");
    // The board in 3D, then back in 2D: the closed 3D view keeps the board's build for a minute.
    await page.evaluate(async () => { await WaffleLazy.need(WaffleLazy.forAction("view-3d", "pcb") || []); WaffleNavHost.act("view-3d"); });
    await page.waitForFunction(() => globalThis.Waffle3D?.isOpen());
    await page.waitForTimeout(1000);
    await page.evaluate(() => WaffleNavHost.act("view-2d"));
    await page.waitForFunction(() => !Waffle3D.isOpen());
    await page.waitForTimeout(2000);
    await closeAndCollect(page, "the closed demo project and its board");
    assert.deepEqual(errors, []);
    await page.close();
    await denseBoard(browser);
    console.log("PASS browser-close-releases-project: the closed demo project and its board were collected after 2D, 3D and Properties, and the closed 1,600-item board with DRC findings and every sampled object of it");
  } finally { await browser.close(); }
}

// Closes the project __closed names, then collects garbage until its project, board and sampled objects are
// gone (a few tries: the editor lets go of some caches in idle tasks after the close).
async function closeAndCollect(page, what) {
  await page.locator('[data-action="close-project"]').first().evaluate(button => button.click());
  await page.waitForFunction(() => WaffleNavHost.project()?.name !== __closed.name);
  await page.waitForTimeout(3000);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("HeapProfiler.enable");
  let held;
  for (let attempt = 0; attempt < 5; attempt++) {
    await cdp.send("HeapProfiler.collectGarbage");
    held = await page.evaluate(() => ({project: !!__closed.project.deref(), board: !!__closed.board.deref(), items: __closed.items.filter(r => r.deref()).length}));
    if (!held.project && !held.board && !held.items) break;
    await page.waitForTimeout(1000);
  }
  assert.deepEqual(held, {project: false, board: false, items: 0}, what + " are collected");
}

async function denseBoard(browser) {
  const page = await browser.newPage({viewport: {width: 1400, height: 900}, reducedMotion: "reduce"});
  const errors = []; page.on("pageerror", e => errors.push(e.message)); page.setDefaultTimeout(60000);
  await page.goto(url);
  await page.waitForFunction(() => !!globalThis.WaffleNavHost && document.readyState === "complete");
  await page.addScriptTag({path: path.join(__dirname, "../pcb/dense-board.js")});
  const shown = await page.evaluate(async () => {
    for (const g of document.querySelectorAll("dialog[open]")) g.close();
    const H = WaffleNavHost, wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const built = makeWaffleBenchmarkBoard(40), source = Waffle.project("Dense board");
    source.documents = [built.d]; source.library = [...built.defs.values()];
    let k = 0;
    for (const i of built.d.items) { if (i.kind === "part") i.pinNets = {"1": "N" + (k % 64), "2": "N" + ((k + 1) % 64)}; else i.net = "N" + (k % 64); k++; }
    await H.openProject(source, {copy: true, dirty: false});
    const project = H.project(), board = project.documents.find(d => d.kind === "pcb");
    await H.selectDocument(board.id);
    await H.act("drc");
    for (let n = 0; n < 150 && !(globalThis.WaffleChecks?.summary?.()?.total > 0); n++) await wait(200);
    await wait(2000);
    // Properties for a part, a via, a track and the board's overview.
    for (const kind of ["part", "via", "track", null]) { const o = kind && board.items.find(i => i.kind === kind); H.select(o ? [o.id] : []); H.flushChrome(); await wait(200); }
    const sample = board.items.filter((_, j) => j % 16 === 0);
    globalThis.__closed = {project: new WeakRef(project), board: new WeakRef(board), items: sample.map(i => new WeakRef(i)), name: project.name};
    return {items: board.items.length, problems: globalThis.WaffleChecks?.summary?.()?.total || 0, sample: sample.length};
  });
  assert.equal(shown.items, 1600);
  assert.ok(shown.problems > 0, "DRC has findings on the benchmark board");
  await page.waitForTimeout(2000);
  await closeAndCollect(page, "the closed benchmark board, its project and its " + shown.sample + " sampled objects");
  assert.deepEqual(errors, []);
  await page.close();
}
run().catch(error => { console.error(error); process.exit(1); });
