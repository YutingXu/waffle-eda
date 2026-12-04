"use strict";

// A real pointer drag on a track segment of the demo board slides it (WaffleRouter.slideSession through the drag
// re-route plumbing): a live preview while dragging, the model untouched until the drop, one undo step, no errors.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const APP_URL = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;

module.exports = async function trackSlide(browser) {
  const context = await browser.newContext({viewport: {width: 1280, height: 880}, reducedMotion: "reduce"});
  const page = await context.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("console", m => { if (m.type() === "error") errors.push(m.text()); });
  page.setDefaultTimeout(15000);
  try {
    await page.goto(APP_URL);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => globalThis.WaffleNavHost && globalThis.WaffleLazy && !WaffleNavHost.isStarter?.());
    // The demo board, fitted, with the router loaded; candidate segments, longest first.
    const candidates = await page.evaluate(async () => {
      const h = WaffleNavHost, board = h.project().documents.find(d => d.kind === "pcb");
      await h.selectDocument(board.id);
      await WaffleLazy.need(["WaffleRouter", "WaffleUndoStore", "WaffleConnectivity"]);
      h.view().fit(h.doc(), h.defs(), "board"); h.redraw();
      const rect = h.canvas().getBoundingClientRect(), out = [];
      for (const t of h.doc().items) {
        if (t.kind !== "track" || t.locked) continue;
        for (let k = 0; k + 1 < t.points.length; k++) {
          if (WaffleRouter.slideRefusal(h.doc(), t, k)) continue;
          const a = t.points[k], b = t.points[k + 1], len = Math.hypot(b[0] - a[0], b[1] - a[1]);
          const mid = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2], n = [-(b[1] - a[1]) / len, (b[0] - a[0]) / len];
          const s = h.view().worldToScreen(mid), s2 = h.view().worldToScreen([mid[0] + n[0] * .5, mid[1] + n[1] * .5]);
          if (Math.hypot(s2[0] - s[0], s2[1] - s[1]) < 8) continue;
          out.push({id: t.id, index: h.doc().items.indexOf(t), k, len, at: [rect.left + s[0], rect.top + s[1]], to: [rect.left + s2[0], rect.top + s2[1]], before: t.points});
        }
      }
      return out.sort((x, y) => y.len - x.len).slice(0, 20);
    });
    assert.ok(candidates.length, "the demo board has a track segment to slide");
    // Every candidate: a live preview, the model untouched until the drop, the nets as connected as before, and
    // one undo step when the track changed (none when it was held where it was).
    const state = id => page.evaluate(id => ({points: WaffleNavHost.doc().items.find(i => i.id === id)?.points, history: WaffleNavHost.undoSteps().history.length,
      airwires: WaffleConnectivity.inspect(WaffleNavHost.doc(), WaffleNavHost.defs()).airwires.length}), id);
    let slid = null, tried = 0;
    for (const c of candidates) {
      await page.mouse.move(...c.at);
      await page.mouse.down();
      if (!await page.evaluate(id => WaffleNavHost.drag()?.item?.id === id, c.id)) { await page.keyboard.press("Escape"); await page.mouse.up(); continue; }
      const before = await state(c.id);
      await page.mouse.move(...c.to, {steps: 6});
      const mid = await page.evaluate(id => {
        const h = WaffleNavHost, d = h.drag();
        return {slide: !!d?.slide, preview: !!d?.reroute?.preview?.()?.preview?.length, status: document.getElementById("status").textContent,
          points: h.doc().items.find(i => i.id === id).points};
      }, c.id);
      if (!mid.slide) { await page.keyboard.press("Escape"); await page.mouse.up(); continue; }   // a grouped track moves with its group
      tried++;
      assert.ok(mid.preview, "a live slide preview: " + JSON.stringify(mid));
      assert.match(mid.status, /^Slide · /);
      assert.deepEqual(mid.points, c.before, "the model waits for the drop");
      await page.mouse.up();
      await page.waitForFunction(() => !WaffleNavHost.editInProgress?.());
      const after = await state(c.id);
      assert.equal(after.airwires, before.airwires, c.id + " segment " + c.k + " keeps the nets connected");
      if (JSON.stringify(after.points) === JSON.stringify(c.before)) { assert.equal(after.history, before.history, "held: no undo step"); continue; }
      assert.equal(after.history, before.history + 1, "one undo step");
      await page.evaluate(() => WaffleNavHost.act("undo"));
      assert.deepEqual(await page.evaluate(id => WaffleNavHost.doc().items.find(i => i.id === id).points, c.id), c.before);
      slid ||= c;
    }
    assert.ok(tried >= 6 && slid, "segments of the demo board slid: " + tried);
    assert.deepEqual(errors, []);
    await context.close();
    // Cold router: the track waits where it is ("Loading…"), the slide happens once the router arrives; a failed load
    // cancels the drag instead of moving the track rigidly.
    for (const fail of [false, true]) {
      const cold = await coldPage(browser, fail), {page: pg} = cold, coldId = await pg.evaluate(i => WaffleNavHost.doc().items[i].id, slid.index);
      try {
        await pg.mouse.move(...slid.at);
        await pg.mouse.down();
        await pg.mouse.move(...slid.to, {steps: 4});
        const waiting = await pg.evaluate(id => ({points: WaffleNavHost.doc().items.find(i => i.id === id).points, status: document.getElementById("status").textContent, router: !!globalThis.WaffleRouter}), coldId);
        if (!fail) {
          assert.equal(waiting.router, false);
          assert.deepEqual(waiting.points, slid.before, "the track waits while the router loads");
          assert.match(waiting.status, /Loading/);
          await pg.evaluate(() => releaseRouterScripts());
          await pg.waitForFunction(() => !!WaffleNavHost.drag()?.reroute);
          await pg.mouse.up();
          await pg.waitForFunction(() => !WaffleNavHost.editInProgress?.());
          const done = await pg.evaluate(id => WaffleNavHost.doc().items.find(i => i.id === id).points, coldId);
          assert.notDeepEqual(done, slid.before, "it slid on the drop");
        } else {
          await pg.mouse.up();
          await pg.waitForFunction(() => !WaffleNavHost.drag());
          const out = await pg.evaluate(id => ({points: WaffleNavHost.doc().items.find(i => i.id === id).points, status: document.getElementById("status").textContent}), coldId);
          assert.deepEqual(out.points, slid.before, "a failed load moves nothing");
          assert.match(out.status, /did not load/);
        }
        assert.deepEqual(cold.errors, []);
      } finally { await cold.context.close(); }
    }
    console.log("PASS track slide in the browser: " + tried + " segments with live previews, connectivity kept, undo; cold router waits, failed load cancels");
  } finally {
    await context.close().catch(() => {});
  }
};

// The demo board with the router held back (fail: its load rejects), as tests/pcb/browser-cold-drag-reroute.js does.
async function coldPage(browser, fail) {
  const context = await browser.newContext({viewport: {width: 1280, height: 880}, reducedMotion: "reduce"});
  const page = await context.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(15000);
  await page.goto(APP_URL);
  await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
  await page.waitForFunction(() => globalThis.WaffleNavHost && globalThis.WaffleLazy && !WaffleNavHost.isStarter?.());
  await page.evaluate(async fail => {
    const h = WaffleNavHost, board = h.project().documents.find(d => d.kind === "pcb");
    await h.selectDocument(board.id);
    await WaffleLazy.need(["WaffleUndoStore", "WaffleConnectivity"]);
    if (globalThis.WaffleRouter) throw Error("Expected WaffleRouter to still be cold.");
    h.view().fit(h.doc(), h.defs(), "board"); h.redraw();
    if (fail) {
      const need = WaffleLazy.need;
      globalThis.WaffleLazy = Object.freeze({...WaffleLazy, need(names, options) { return (Array.isArray(names) ? names : [names]).includes("WaffleRouter") ? Promise.reject(Error("offline")) : need(names, options); }});
      return;
    }
    const head = document.head, append = head.append.bind(head), held = [];
    const files = new Set(["packages/pcb-routing/router.js", "packages/pcb-routing/diffpair.js", "packages/pcb-routing/route-feel.js", "packages/pcb-routing/drag-reroute.js"]);
    head.append = (...nodes) => { for (const node of nodes) { if (node.tagName === "SCRIPT" && files.has(node.getAttribute("src"))) held.push(node); else append(node); } };
    globalThis.releaseRouterScripts = () => { delete head.append; append(...held); };
  }, fail);
  return {context, page, errors};
}
