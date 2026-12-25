"use strict";
// Design Insights in the editor after a change that is not on the net itself (issue #291): a
// stitching via added beside another net's layer change clears that net's insight, and a live
// refill, which edits no object, brings the return-path check up to date with the new copper.
// After each step the editor's list equals a from-scratch analysis of the board.
// Driven by tests/integration-browser.cjs; alone: node tests/integration-browser.cjs --step browser-insights-refill
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const editor = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;

module.exports = async function insightsRefill(browser) {
  const page = await browser.newPage({viewport: {width: 1440, height: 960}, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(15000);
  try {
    await page.goto(editor);
    await page.waitForFunction(() => globalThis.WaffleNavHost && globalThis.WafflePrefs);
    await page.evaluate(async () => {
      const h = WaffleNavHost;
      // Copper is refilled only when this test lets it, so that the refill lands after the
      // check has run on the edit, as it does on a large board.
      await WaffleLazy.need(["WaffleStackup", "WaffleInsightsUI", "WafflePolygonPour"]);
      WafflePolygonPour.live.setMode("manual");
      const p = Waffle.project("Return path", []), pcb = p.documents.find(d => d.kind === "pcb");
      const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];
      pcb.name = "Return"; pcb.outline = rect(0, 0, 60, 40);
      pcb.stackup = {version: 1, layers: WaffleStackup.build(["Signal", "Plane", "Plane", "Signal"]).layers};
      pcb.items = [
        {id: "g1", kind: "polygon", net: "GND", layer: "Inner 1", points: rect(0, 0, 60, 40), removeDeadCopper: false},
        {id: "g2", kind: "polygon", net: "GND", layer: "Inner 2", points: rect(0, 0, 60, 40), removeDeadCopper: false}];
      for (const [k, x] of [[0, 15], [1, 40]]) pcb.items.push(
        {id: "top" + k, kind: "track", net: "CLK" + k, layer: "Top", width: .2, points: [[x, 5], [x, 20]]},
        {id: "via" + k, kind: "via", net: "CLK" + k, x, y: 20, diameter: .6, drill: .3, layer: "Multi"},
        {id: "bot" + k, kind: "track", net: "CLK" + k, layer: "Bottom", width: .2, points: [[x, 20], [x, 35]]});
      await h.replaceProject(p, {force: true, dirty: false});
      h.selectDocument(pcb.id);
      h.act("repour");
    });
    // What the editor shows for a net, once its list equals a from-scratch analysis.
    const settle = async (label, want) => {
      await page.evaluate(() => WaffleInsightsUI.schedule({now: true}));
      try {
        await page.waitForFunction(want, null, {timeout: 15000});
        await page.waitForFunction(() => {
          const h = WaffleNavHost, keys = list => list.map(x => x.key).sort().join("\n");
          if (!WaffleInsights.check("returnPlane") || !globalThis.WaffleSI || WaffleInsightsUI.running()) return false;
          return keys(WaffleInsightsUI.current()) === keys(WaffleInsights.visible(h.project(), WaffleInsights.analyze(h.project(), h.doc(), h.defs(), {prefs: true}).insights));
        }, null, {timeout: 15000});
      } catch (error) {
        const seen = await page.evaluate(() => ({shown: WaffleInsightsUI.current().map(x => x.check + " " + x.net + ": " + x.message), last: WaffleInsightsUI.lastPass()}));
        throw Error(label + ": " + error.message.split("\n")[0] + "\n" + JSON.stringify(seen, null, 1));
      }
      return page.evaluate(() => WaffleInsightsUI.lastPass());
    };
    const stitch = net => `WaffleInsightsUI.current().filter(x => x.check === "returnPlane" && x.net === "${net}" && /stitching via/.test(x.message)).length`;
    const gaps = net => `WaffleInsightsUI.current().filter(x => x.check === "returnPlane" && x.net === "${net}" && /gap/.test(x.message)).length`;

    await settle("open", `${stitch("CLK0")} === 1 && ${stitch("CLK1")} === 1`);
    // A GND via beside CLK0's layer change: an edit of another net's object.
    await page.evaluate(() => { const h = WaffleNavHost, d = h.doc(); h.edit(() => { d.items.push({id: "s0", kind: "via", net: "GND", x: 16.2, y: 20, diameter: .6, drill: .3, layer: "Multi"}); }, "Stitching via"); });
    let last = await settle("stitching via added", `${stitch("CLK0")} === 0 && ${stitch("CLK1")} === 1`);
    assert.equal(last.mode, "incremental", "an added via is not a reason to start over");
    // A wide via of another net under CLK1's Top track. The check runs on the edit while the
    // copper is still as it was.
    await page.evaluate(() => { const h = WaffleNavHost, d = h.doc(); h.edit(() => { d.items.push({id: "h1", kind: "via", net: "AUX", x: 40, y: 10, diameter: 2.4, drill: 1.2, layer: "Multi"}); }, "Wide via"); });
    await settle("wide via, copper as it was", `${gaps("CLK1")} === 0`);
    // Live pours on: the stale planes refill in the background, a change that edits no object.
    // The plane opens under CLK1 and the track over the opening is reported.
    await page.evaluate(() => WafflePolygonPour.live.setMode("live"));
    last = await settle("refilled around the wide via", `${gaps("CLK1")} > 0`);
    // Undo the via: the next refill closes the opening again.
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await settle("undone", `${gaps("CLK1")} === 0 && ${stitch("CLK0")} === 0`);
    assert.deepEqual(errors, []);
    console.log("PASS browser Insights: a stitching via and a live refill bring the return-path check up to date (" + last.mode + " pass after the refill)");
  } finally { await page.close(); }
};
