"use strict";

// Route in Corridor in the editor: with nothing selected it asks for a click inside a room; Escape never
// clears it (only running the command again does); routes stay inside it; deleting its room clears it with a
// message and unchecks the menu item, and a route started then is not confined.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const APP_URL = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;

async function routeCorridor(browser) {
  const context = await browser.newContext({viewport: {width: 1280, height: 880}, reducedMotion: "reduce"});
  const page = await context.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(15000);
  try {
    await page.goto(APP_URL);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => globalThis.WaffleNavHost && !WaffleNavHost.isStarter?.());
    await page.locator("#document-tabs [data-kind=pcb]:visible").first().click();
    await page.waitForFunction(() => WaffleNavHost.doc().kind === "pcb");
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleRouter", "WaffleCamera"]);
      const h = WaffleNavHost, board = h.doc();
      h.edit(() => {
        board.grid = .05; board.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
        const pad = (id, x, y) => ({id, kind: "pad", number: "1", x, y, w: .6, h: .6, drill: 0, shape: "round", layer: "Top", net: "SIG"});
        board.items = [pad("a", 4, 4), pad("b", 24, 4)];
        board.rooms = [{id: "rm", name: "ARCH", points: [[2, 2], [6, 2], [6, 10], [22, 10], [22, 2], [26, 2], [26, 14], [2, 14]]}];
      });
      h.select([]);
      WaffleCamera.takeCamera(h.view()); h.view().fit(board, h.defs(), "board"); h.redraw();
    });
    const settle = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    const status = () => page.evaluate(() => document.getElementById("status")?.textContent || "");
    const checked = () => page.evaluate(() => document.querySelector('[data-action="route-corridor"]').getAttribute("aria-checked"));
    const put = async (p, click = false) => {
      const xy = await page.evaluate(p => { const h = WaffleNavHost, b = h.canvas().getBoundingClientRect(), s = h.view().worldToScreen(p); return [b.left + s[0], b.top + s[1]]; }, p);
      await page.mouse.move(...xy); if (click) await page.mouse.click(...xy);
      await settle();
    };
    const route = async () => {
      await page.evaluate(() => { const d = WaffleNavHost.doc(); WaffleNavHost.edit(() => { d.items = d.items.filter(i => i.kind !== "track"); }); WaffleNavHost.act("route"); });
      await put([4, 4], true); await put([24, 4]); await put([24, 4], true);
      return page.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "track").map(t => t.points));
    };
    // Nothing selected: click inside a room.
    await page.evaluate(() => WaffleNavHost.act("route-corridor")); await settle();
    assert.match(await status(), /click inside a room/);
    await put([4, 12], true);
    assert.match(await status(), /Routes stay inside the room ARCH/);
    assert.equal(await checked(), "true");
    // Escape in Select, and after a route, keeps it; the route goes over the arch.
    await page.locator("#canvas").focus();
    for (let i = 0; i < 2; i++) { await page.keyboard.press("Escape"); await settle(); }
    assert.equal(await checked(), "true");
    let tracks = await route();
    assert.ok(tracks.length === 1 && tracks[0].some(p => p[1] > 9.9), JSON.stringify(tracks));
    for (let i = 0; i < 2; i++) { await page.keyboard.press("Escape"); await settle(); }
    assert.equal(await checked(), "true");
    // Deleting the room clears it, once, with a message; the next route is not confined.
    await page.evaluate(() => { const h = WaffleNavHost, b = h.doc(); h.edit(() => { b.rooms = []; }); }); await settle();
    assert.match(await status(), /The corridor's room was deleted; routing is no longer confined/);
    assert.equal(await checked(), "false");
    tracks = await route();
    assert.deepEqual(tracks, [[[4, 4], [24, 4]]]);
    // Running the command again clears it.
    await page.evaluate(() => { const h = WaffleNavHost, b = h.doc(); h.edit(() => { b.rooms = [{id: "rm", name: "ARCH", points: [[2, 2], [26, 2], [26, 14], [2, 14]]}]; }); h.select(["a"]); h.act("route-corridor"); });
    await settle();
    assert.equal(await checked(), "true");
    await page.evaluate(() => WaffleNavHost.act("route-corridor")); await settle();
    assert.equal(await checked(), "false");
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
  console.log("PASS Route in Corridor: room pick, Escape keeps it, confined route, deleted room clears it, toggle");
}

if (require.main === module) {
  require("../support/standalone-chromium.cjs")({channel: "chrome"}, routeCorridor, error => {
    console.error(error);
    process.exitCode = 1;
  });
}
module.exports = routeCorridor;
