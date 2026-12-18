"use strict";

// Closing a comparison releases it. The Change table (Project › Compare › Change table…) is opened,
// filled from a saved project ZIP and closed several times, with the pointer crossing its lists as a
// user's would. After the first round (which loads the comparison modules and their styles once) the
// document's node count stays flat and no closed dialog survives as a detached tree. The overlay
// scrollbars (shell/ui/overlay-scroll.js) used to keep every scroller the pointer had crossed in a Map, so
// each closed Change table stayed in memory with its whole subtree (about 220 nodes on the soak's
// schematic bench; about 2,000 for each visual comparison, Project › Compare › Compare…). The visual
// comparison is opened and closed the same way, and a removed scroller whose edge the pointer reached
// is collected as well. A scroller leaves with its thumb at once, with no pointer move after it: a
// context menu closed with Escape while the pointer rests on its scroll edge, and a Change table closed
// with Escape while a thumb is held (Chromium sends that lost capture to the document and the release
// to the canvas, so the drag used to outlive the dialog and block every later edge hover). The suite
// clicks with the plain mouse and waits on booleans: a locator click or an element handle would itself
// keep the closed dialog alive.
// Run standalone: node tests/history/browser-compare-release.js
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const {once} = require("node:events");
const {pathToFileURL} = require("node:url");
const {projectZIP} = require("../support/browser-native-project.cjs");

const ROUNDS = 6;

async function compareRelease(browser) {
  const page = await browser.newPage({viewport:{width:1280, height:860}, reducedMotion:"reduce"}), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(15000);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "waffle-compare-release-"));
  const cdp = await page.context().newCDPSession(page);
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => globalThis.WaffleNavHost?.doc()?.kind === "pcb");
    // The overlay scrollbars load at idle or on the first scroll; a long session always has them.
    await page.evaluate(() => WaffleLazy.need("WaffleOverlayScroll"));
    const baseline = path.join(dir, "baseline.zip");
    const saved = JSON.parse(await page.evaluate(() => JSON.stringify(WaffleNavHost.project())));
    await fs.writeFile(baseline, (await projectZIP(saved)).buffer);
    // Moved parts on each document and a page's worth of new tracks, so the dialog and its change list
    // scroll, as on the soak's schematic bench.
    await page.evaluate(() => {
      const h = WaffleNavHost;
      for (const d of h.project().documents.filter(d => d.kind === "pcb" || d.kind === "schematic")) {
        h.selectDocument(d.id);
        const parts = h.doc().items.filter(i => i.kind === "part");
        h.edit(() => { for (const p of parts) p.x += 1.27; }, "Move parts", parts);
      }
      h.selectDocument(h.project().documents.find(d => d.kind === "pcb").id);
      h.edit(() => { for (let i = 0; i < 60; i++) h.doc().items.push({id:"release-track-" + i, kind:"track", layer:"Top", width:.25, net:"", points:[[i, 0], [i, 3]]}); }, "Add tracks");
      h.select([]);
    });

    const counters = async () => {
      // A shown thumb fades 900 ms after its scroller last scrolled; until then its timer still holds it.
      await page.evaluate(() => new Promise(r => setTimeout(() => requestAnimationFrame(() => r()), 1000)));
      await cdp.send("HeapProfiler.collectGarbage"); await cdp.send("HeapProfiler.collectGarbage");
      const {nodes, jsEventListeners} = await cdp.send("Memory.getDOMCounters");
      // A short-lived inspector, so its node identifiers do not keep anything into the next round.
      const inspector = await page.context().newCDPSession(page);
      try {
        await inspector.send("DOM.enable");
        const {detachedNodes} = await inspector.send("DOM.getDetachedDomNodes");
        const dialogs = detachedNodes.filter(t => t.treeNode.nodeName === "DIALOG").length;
        return {nodes, listeners:jsEventListeners, detached:detachedNodes.reduce((n, t) => n + t.retainedNodeIds.length, 0), dialogs};
      } finally { await inspector.detach(); }
    };
    async function openCompare() {
      await page.evaluate(() => WaffleNavHost.act("compare"));
      const dialog = page.getByRole("dialog", {name:"Change table"});
      const picker = await page.context().newCDPSession(page);
      try {
        await picker.send("Page.enable");
        await picker.send("Page.setInterceptFileChooserDialog", {enabled:true});
        // A plain mouse click: a locator click leaves Playwright's own mark on the button, and that mark
        // keeps the closed dialog alive, which would hide what the app itself releases.
        await dialog.getByRole("button", {name:"Choose project ZIP…"}).waitFor();
        const at = await page.evaluate(() => {
          const b = [...document.querySelectorAll('dialog[aria-label="Change table"] button')].find(b => !b.hidden && /ZIP/.test(b.textContent));
          const r = b.getBoundingClientRect(); return {x:r.left + r.width / 2, y:r.top + r.height / 2};
        });
        const [opened] = await Promise.all([once(picker, "Page.fileChooserOpened", {signal:AbortSignal.timeout(15000)}), page.mouse.click(at.x, at.y)]);
        await picker.send("DOM.setFileInputFiles", {backendNodeId:opened[0].backendNodeId, files:[baseline]});
      } finally { await picker.detach(); }
      await dialog.getByRole("status").filter({hasText:/Working design · \d+–\d+ of \d+ changes?/}).waitFor();
    }
    async function compare() {
      await openCompare();
      // The pointer crosses the dialog, its change list and its detail pane, away from their edges; the
      // keyboard closes it. Before the fix each closed dialog stayed with every scroller it had crossed.
      const boxes = await page.evaluate(() => ['dialog[aria-label="Change table"]', 'dialog[aria-label="Change table"] .rev-list', 'dialog[aria-label="Change table"] .rev-detail'].map(s => {
        const r = document.querySelector(s)?.getBoundingClientRect(); return r && {x:r.left, y:r.top, w:r.width, h:r.height};
      }).filter(Boolean));
      for (const b of boxes) await page.mouse.move(b.x + b.w / 2, b.y + b.h / 2, {steps:4});
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector('dialog[aria-label="Change table"]'));
    }

    const rows = [];
    for (let i = 0; i < ROUNDS; i++) { await compare(); rows.push(await counters()); }
    const report = rows.map((r, i) => (i + 1) + ": " + r.nodes + " nodes, " + r.detached + " detached").join("; ");
    const growth = rows.at(-1).nodes - rows[0].nodes;
    // Each leaked Change table here was over 100 nodes, so five rounds of growth stay far below that.
    assert.ok(growth <= 40, "the Change table leaves nothing behind once closed: " + growth + " more nodes after " + (ROUNDS - 1) + " rounds (" + report + ")");
    assert.ok(rows.every(r => r.dialogs === 0), "no closed Change table survives as a detached tree (" + report + ")");
    assert.ok(rows.at(-1).detached <= 8, "detached nodes stay few: " + report);
    assert.ok(rows.at(-1).listeners - rows[0].listeners <= 8, "event listeners stay flat: " + rows.map(r => r.listeners).join(", "));

    // The visual comparison (Project › Compare › Compare…) shares the overlay scrollbars: its change
    // list and inspector scroll. It too leaves nothing behind once closed.
    async function visual() {
      await page.evaluate(async before => {
        const [V] = await Promise.all([WaffleLazy.need("WaffleDiffView"), WaffleLazy.need("WaffleGitPicker")]);
        const after = await WaffleGit.readSpec({type:"working"}, WaffleNavHost);
        await V.start({project:before, label:"baseline.zip"}, {project:after.project, label:after.label, working:true});
      }, saved);
      // A boolean: waitForFunction hands back a handle to a truthy result, and a handle to a row would keep it.
      await page.waitForFunction(() => !!document.querySelector("section.dv .dv-list [role=option]"));
      const boxes = await page.evaluate(() => ["section.dv", "section.dv .dv-list"].map(s => {
        const r = document.querySelector(s)?.getBoundingClientRect(); return r && {x:r.left, y:r.top, w:r.width, h:r.height};
      }).filter(Boolean));
      for (const b of boxes) await page.mouse.move(b.x + b.w / 2, b.y + b.h / 2, {steps:4});
      await page.evaluate(() => WaffleDiffView.close());
      await page.waitForFunction(() => !document.querySelector("section.dv"));
    }
    const views = [];
    for (let i = 0; i < 4; i++) { await visual(); views.push(await counters()); }
    const viewReport = views.map((r, i) => (i + 1) + ": " + r.nodes + " nodes, " + r.detached + " detached").join("; ");
    assert.ok(views.at(-1).nodes - views[0].nodes <= 40, "the visual comparison leaves nothing behind once closed (" + viewReport + ")");
    assert.ok(views.at(-1).detached <= 8, "detached nodes stay few after the visual comparison: " + viewReport);

    // The same for any scroller: one whose edge the pointer reached, with its thumb shown, is collected
    // once it leaves the document, and its thumb goes with it.
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleOverlayScroll");
      const s = Object.assign(document.createElement("div"), {id:"release-probe"});
      s.style.cssText = "position:fixed;left:200px;top:200px;width:300px;height:200px;overflow:auto;z-index:5";
      s.append(Object.assign(document.createElement("div"), {style:"height:2000px"}));
      document.body.append(s);
      WaffleOverlayScroll.show(s);
      globalThis.__releaseProbe = new WeakRef(s);
    });
    await page.mouse.move(350, 300, {steps:3});
    await page.mouse.move(497, 300, {steps:3});
    await page.waitForFunction(() => WaffleOverlayScroll.thumbs().length > 0);
    // Removed with the pointer resting on its edge: no pointer move follows, as when a key closes it.
    await page.evaluate(() => document.getElementById("release-probe").remove());
    // A frame and a task pass, and the shown thumb's fade timer (900 ms) is still far off.
    const settle = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0))));
    const collect = async () => { await settle(); await cdp.send("HeapProfiler.collectGarbage"); await cdp.send("HeapProfiler.collectGarbage"); };
    // A thumb still drawn: shown, in the document, and what the pointer at x, y hits.
    const leftOver = (x, y) => page.evaluate(([x, y]) => ({shown:[...document.querySelectorAll(".ui-scroll-thumb[data-shown]")].filter(t => t.getClientRects().length).length,
      hit:!!document.elementFromPoint(x, y)?.classList.contains("ui-scroll-thumb")}), [x, y]);
    await collect();
    const probe = await page.evaluate(() => ({collected:globalThis.__releaseProbe.deref() === undefined,
      thumbs:WaffleOverlayScroll.thumbs().filter(t => t.isConnected).length}));
    assert.equal(probe.collected, true, "a removed scroller is not kept by its overlay scrollbar, with no pointer move after it");
    assert.equal(probe.thumbs, 0, "a removed scroller's thumb leaves with it");
    assert.deepEqual(await leftOver(497, 300), {shown:0, hit:false}, "no thumb is left where the removed scroller's edge was");

    // The Projects context menu (from its tab) in a short window scrolls. The pointer rests on its scroll edge, so its
    // thumb is hot (wide and grabbable), and Escape closes the menu without a pointer move.
    await page.setViewportSize({width:1280, height:290});
    const header = await page.evaluate(() => {
      const r = document.querySelector('[data-dock-tab="projects"]').getBoundingClientRect();
      return {x:r.left + 5, y:r.top + r.height / 2};
    });
    await page.mouse.click(header.x, header.y, {button:"right"});
    await page.waitForFunction(() => { const m = document.querySelector(".nav-menu-portal .nav-menu"); return !!m && m.scrollHeight > m.clientHeight + 1; });
    const edge = await page.evaluate(() => {
      const m = document.querySelector(".nav-menu-portal .nav-menu"), r = m.getBoundingClientRect();
      globalThis.__releaseMenu = new WeakRef(m);
      return {x:r.right - 4, y:r.top + r.height / 2};
    });
    await page.mouse.move(edge.x - 60, edge.y, {steps:3});
    await page.mouse.move(edge.x, edge.y, {steps:3});
    await page.waitForFunction(() => !!document.querySelector(".ui-scroll-thumb[data-hot][data-shown]"));
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".nav-menu-portal .nav-menu"));
    await collect();
    assert.deepEqual(await leftOver(edge.x, edge.y), {shown:0, hit:false}, "the closed menu's thumb leaves with it: not shown, not under the resting pointer");
    assert.equal(await page.evaluate(() => globalThis.__releaseMenu.deref() === undefined), true, "the closed menu is not kept by its thumb");
    // An app bar menu is a <details>: Escape closes it and hides its list, which stays in the document.
    // Its thumb (in the app bar's layer) goes as the list is hidden, again with no pointer move.
    const editMenu = await page.evaluate(() => {
      const s = [...document.querySelectorAll(".appbar .work-menu > summary")].find(s => s.textContent.trim() === "Edit").getBoundingClientRect();
      return {x:s.left + s.width / 2, y:s.top + s.height / 2};
    });
    await page.mouse.click(editMenu.x, editMenu.y);
    await page.waitForFunction(() => { const m = document.querySelector(".appbar .work-menu[open] > .menu-items"); return !!m && m.scrollHeight > m.clientHeight + 1; });
    const listEdge = await page.evaluate(() => { const r = document.querySelector(".appbar .work-menu[open] > .menu-items").getBoundingClientRect(); return {x:r.right - 4, y:r.top + r.height / 2}; });
    await page.mouse.move(listEdge.x - 60, listEdge.y, {steps:3});
    await page.mouse.move(listEdge.x, listEdge.y, {steps:3});
    await page.waitForFunction(() => !!document.querySelector(".ui-scroll-thumb[data-hot][data-shown]"));
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector(".appbar .work-menu[open]"));
    await settle();
    assert.deepEqual(await leftOver(listEdge.x, listEdge.y), {shown:0, hit:false}, "a closed app bar menu's thumb goes as its list hides: not shown, not under the resting pointer");
    // A scroller hidden outright (hidden, display: none) loses its thumb the same way.
    await page.evaluate(() => {
      const s = Object.assign(document.createElement("div"), {id:"release-hidden"});
      s.style.cssText = "position:fixed;left:200px;top:60px;width:300px;height:200px;overflow:auto;z-index:5";
      s.append(Object.assign(document.createElement("div"), {style:"height:2000px"}));
      document.body.append(s);
    });
    await page.mouse.move(350, 150, {steps:3});
    await page.mouse.move(497, 150, {steps:3});
    await page.waitForFunction(() => !!document.querySelector(".ui-scroll-thumb[data-hot][data-shown]"));
    await page.evaluate(() => { document.getElementById("release-hidden").hidden = true; });
    await settle();
    assert.deepEqual(await leftOver(497, 150), {shown:0, hit:false}, "a hidden scroller's thumb goes as it hides");
    await page.evaluate(() => document.getElementById("release-hidden").remove());
    await page.setViewportSize({width:1280, height:860});

    // A thumb held in the Change table when Escape closes it, released only afterwards.
    await openCompare();
    const grip = await page.evaluate(() => {
      const list = [...document.querySelectorAll('dialog[aria-label="Change table"] *')].find(e => e.scrollHeight - e.clientHeight > 40 && /auto|scroll/.test(getComputedStyle(e).overflowY));
      const r = list.getBoundingClientRect();
      globalThis.__releaseDialog = new WeakRef(list.closest("dialog"));
      return {x:r.right - 4, y:r.top + 30};
    });
    await page.mouse.move(grip.x - 60, grip.y, {steps:3});
    await page.mouse.move(grip.x, grip.y, {steps:3});
    await page.waitForFunction(() => !!document.querySelector('dialog[aria-label="Change table"] .ui-scroll-thumb[data-hot]'));
    const held = await page.evaluate(() => { const r = document.querySelector('dialog[aria-label="Change table"] .ui-scroll-thumb[data-hot]').getBoundingClientRect(); return {x:r.left + r.width / 2, y:r.top + Math.min(10, r.height / 2)}; });
    await page.mouse.move(held.x, held.y);
    await page.mouse.down();
    await page.mouse.move(held.x, held.y + 20, {steps:3});
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector('dialog[aria-label="Change table"]'));
    await page.mouse.up();
    await collect();
    assert.equal(await page.evaluate(() => globalThis.__releaseDialog.deref() === undefined), true, "a Change table closed mid-drag is not kept by the drag");
    // The drag is over: another scroller's edge lights its thumb again.
    await page.evaluate(() => {
      const s = Object.assign(document.createElement("div"), {id:"release-after"});
      s.style.cssText = "position:fixed;left:200px;top:200px;width:300px;height:200px;overflow:auto;z-index:5";
      s.append(Object.assign(document.createElement("div"), {style:"height:2000px"}));
      document.body.append(s);
    });
    await page.mouse.move(350, 300, {steps:3});
    await page.mouse.move(497, 300, {steps:3});
    const relit = await page.waitForFunction(() => !!document.querySelector(".ui-scroll-thumb[data-hot]"), null, {timeout:3000}).then(() => true, () => false);
    await page.evaluate(() => document.getElementById("release-after").remove());
    assert.equal(relit, true, "after a drag whose thumb left, a scroller's edge lights its thumb again");
    assert.deepEqual(errors, []);
    console.log("PASS compare release: " + ROUNDS + " Change table rounds, " + growth + " nodes of growth (" + report + "); visual comparison " + viewReport +
      "; a removed scroller, a menu closed under the pointer and a Change table closed mid-drag are collected with their thumbs");
  } finally {
    await cdp.detach().catch(() => {});
    await page.close();
    await fs.rm(dir, {recursive:true, force:true});
  }
}

if (require.main === module)
  require("../support/standalone-chromium.cjs")({headless:true, ...(process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"})}, compareRelease, error => { console.error(error); process.exitCode = 1; });
module.exports = compareRelease;
