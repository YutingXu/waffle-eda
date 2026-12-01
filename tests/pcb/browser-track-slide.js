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
      await WaffleLazy.need(["WaffleRouter", "WaffleUndoStore"]);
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
          out.push({id: t.id, k, len, at: [rect.left + s[0], rect.top + s[1]], to: [rect.left + s2[0], rect.top + s2[1]], before: t.points});
        }
      }
      return out.sort((x, y) => y.len - x.len).slice(0, 12);
    });
    assert.ok(candidates.length, "the demo board has a track segment to slide");
    let done = null;
    for (const c of candidates) {
      await page.mouse.move(...c.at);
      await page.mouse.down();
      if (!await page.evaluate(id => WaffleNavHost.drag()?.item?.id === id, c.id)) { await page.keyboard.press("Escape"); await page.mouse.up(); continue; }
      const history = await page.evaluate(() => WaffleNavHost.undoSteps().history.length);
      await page.mouse.move(...c.to, {steps: 6});
      const mid = await page.evaluate(id => {
        const h = WaffleNavHost, d = h.drag();
        return {slide: !!d?.slide, preview: !!d?.reroute?.preview?.()?.preview?.length, status: document.getElementById("status").textContent,
          points: h.doc().items.find(i => i.id === id).points};
      }, c.id);
      if (!mid.slide) { await page.keyboard.press("Escape"); await page.mouse.up(); continue; }   // a grouped track moves with its group
      assert.ok(mid.preview, "a live slide preview: " + JSON.stringify(mid));
      assert.match(mid.status, /^Slide · /);
      assert.deepEqual(mid.points, c.before, "the model waits for the drop");
      await page.mouse.up();
      await page.waitForFunction(() => !WaffleNavHost.editInProgress?.());
      const after = await page.evaluate(id => ({points: WaffleNavHost.doc().items.find(i => i.id === id)?.points, history: WaffleNavHost.undoSteps().history.length}), c.id);
      if (JSON.stringify(after.points) === JSON.stringify(c.before)) continue;   // held at once by its neighbours: try another
      assert.equal(after.history, history + 1, "one undo step");
      await page.evaluate(() => WaffleNavHost.act("undo"));
      assert.deepEqual(await page.evaluate(id => WaffleNavHost.doc().items.find(i => i.id === id).points, c.id), c.before);
      done = c;
      break;
    }
    assert.ok(done, "a segment of the demo board slid");
    assert.deepEqual(errors, []);
    console.log("PASS track slide in the browser: live preview, drop, undo (" + done.id + " segment " + done.k + ")");
  } finally {
    await context.close();
  }
};
