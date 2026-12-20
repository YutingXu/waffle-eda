"use strict";
// Online Un-Routed Net in the editor: the board worker leaves it out (its requests say unrouted: false) and the
// findings come from the editor's connectivity of the whole board, the pass that finds the board's shorts. They
// follow the board worker's other net-wide findings, in the connectivity's airwire order, and keep that order
// across edits elsewhere. The pass runs for Un-Routed Net alone (Short-Circuit off online) and not at all with
// both off. A Manual DRC shows its own un-routed findings once, and the edit after it the editor's.
// Run: node tests/checks/browser-drc-unrouted.js
const assert = require("node:assert/strict");
const {pathToFileURL} = require("node:url");
const path = require("node:path");

async function run(browser) {
  const page = await browser.newPage({viewport: {width: 1280, height: 900}}), errors = [];
  page.setDefaultTimeout(20000);
  page.on("pageerror", e => errors.push(e.message));
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleDRCView", "WaffleRules", "WaffleChecks", "WaffleDesignQueryRecord"]);
      const h = WaffleNavHost, R = WaffleRules, Q = WaffleDesignQueryRecord.selector, p = Waffle.project("Un-routed", []);
      const t = (id, net, pts) => ({id, kind: "track", layer: "Top", net, width: .2, points: pts});
      const board = {...Waffle.sheet("pcb", "Un-routed board"), id: "unrouted-board", outline: [[-2, -2], [40, -2], [40, 30], [-2, 30]],
        items: [t("a1", "N1", [[0, 0], [2, 0]]), t("a2", "N1", [[6, 0], [8, 0]]), t("a3", "N1", [[12, 0], [14, 0]]),
          t("b1", "N2", [[0, 6], [2, 6]]), t("b2", "N2", [[6, 6], [8, 6]]),
          t("l1", "LONG1", [[0, 12], [30, 12]]), t("l2", "LONG2", [[0, 18], [32, 18]])]};
      p.documents = [board];
      WaffleDRCView.setEnabled(false);
      await h.replaceProject(p, {force: true, dirty: false});
      const b = h.doc(), rules = R.create({clearance: .15});
      rules.list.push({id: "len", type: "length", name: "MaxLength", enabled: true, priority: 1, scope: Q("all"), min: 0, max: 25});
      h.edit(() => R.store(b, h.project(), rules));
      // Connectivity passes started by the design rule view (the ratsnest's own are not counted).
      await WaffleLazy.need("WaffleConnectivityLive");
      const L = WaffleConnectivityLive;
      window.passes = 0;
      globalThis.WaffleConnectivityLive = Object.freeze({...L, stages(...args) { if (/drc-view/.test(new Error().stack)) window.passes++; return L.stages(...args); }});
      WaffleDRCView.setEnabled(true);
    });
    const settle = () => page.waitForFunction(() => WaffleDRCView.status() === null && WaffleChecks.meta("unrouted-board", "drc")?.pending === false);
    // The board's net-wide findings as published: their types in order, and the un-routed ones' titles.
    const netWide = () => page.evaluate(() => {
      const list = WaffleChecks.violations({doc: "unrouted-board", source: "drc-net"}).map(v => v.raw);
      return {types: list.map(v => v.type), unrouted: list.filter(v => v.type === "unrouted").map(v => v.title + "|" + v.id + "|" + v.otherId)};
    });
    const batchUnrouted = () => page.evaluate(() => {
      const h = WaffleNavHost, b = h.doc();
      return WaffleDRC.batch(b, h.defs(), WaffleRules.stored(b, h.project()), {project: h.project()}).violations
        .filter(v => v.type === "unrouted").map(v => v.title + "|" + v.id + "|" + v.otherId);
    });
    const edit = (id, pts) => page.evaluate(([id, pts]) => { const h = WaffleNavHost; h.edit(() => { h.doc().items.find(i => i.id === id).points = pts; }); }, [id, pts]);
    const afterOthers = r => { const first = r.types.indexOf("unrouted"); return first >= 0 && r.types.slice(first).every(t => t === "unrouted") && r.types.slice(0, first).length > 0; };
    await page.evaluate(() => WaffleNavHost.edit(() => {}));
    await settle();
    let r = await netWide();
    assert.ok(afterOthers(r), "un-routed findings follow the other net-wide findings: " + r.types.join(","));
    assert.equal(r.unrouted.length, 3, "two airwires of N1 and one of N2");
    await page.evaluate(() => WaffleLazy.need("WaffleDRC"));
    assert.deepEqual([...r.unrouted].sort(), [...await batchUnrouted()].sort(), "the editor's un-routed findings are the batch check's");
    const order = r.unrouted;
    // An edit of another net: the length finding is checked again (it moves to the end of the worker's), the
    // un-routed findings keep their order after it.
    await edit("l1", [[0, 12], [31, 12]]);
    await settle();
    r = await netWide();
    assert.ok(afterOthers(r), "after an edit elsewhere: " + r.types.join(","));
    assert.deepEqual(r.unrouted, order, "the un-routed findings keep their order");
    // Joining N1's first two tracks: one airwire less.
    await edit("a2", [[2, 0], [8, 0]]);
    await settle();
    r = await netWide();
    assert.ok(afterOthers(r));
    assert.equal(r.unrouted.length, 2);
    assert.deepEqual([...r.unrouted].sort(), [...await batchUnrouted()].sort(), "after joining two tracks");
    // Short-Circuit off online: the pass still runs, for Un-Routed Net.
    const off = types => page.evaluate(types => { const h = WaffleNavHost, b = h.doc(); h.edit(() => { b.ruleCheckSelection = {...(b.ruleCheckSelection || {}), online: types}; }); }, types);
    await off(["short"]); await settle();
    let passes = await page.evaluate(() => window.passes);
    await edit("b2", [[2, 6], [8, 6]]); await settle();
    r = await netWide();
    assert.ok(await page.evaluate(() => window.passes) > passes, "a connectivity pass for Un-Routed Net alone");
    assert.equal(r.unrouted.length, 1, "N2 joined");
    // Both off: no pass, and no un-routed finding.
    await off(["short", "unrouted"]); await settle();
    passes = await page.evaluate(() => window.passes);
    await edit("a3", [[8, 0], [14, 0]]); await settle();
    r = await netWide();
    assert.equal(await page.evaluate(() => window.passes), passes, "no connectivity pass with both off");
    assert.equal(r.unrouted.length, 0);
    // A Manual DRC: its un-routed findings, once; the next edit's are the editor's again.
    await off([]); await edit("a3", [[12, 0], [14, 0]]); await settle();
    await page.evaluate(() => WaffleDRCView.run());
    await settle();
    r = await netWide();
    assert.deepEqual([...r.unrouted].sort(), [...await batchUnrouted()].sort(), "a Manual DRC shows each un-routed finding once");
    await edit("l2", [[0, 18], [33, 18]]); await settle();
    r = await netWide();
    assert.ok(afterOthers(r), "the edit after a Manual DRC: " + r.types.join(","));
    assert.deepEqual([...r.unrouted].sort(), [...await batchUnrouted()].sort(), "and its un-routed findings once");
    assert.deepEqual(errors, []);
    console.log("PASS online Un-Routed Net from the editor's connectivity: after the other net-wide findings, in order across edits");
  } finally { await page.close(); }
}

module.exports = run;
if (require.main === module) {
  (async () => {
    const browser = await require("../support/playwright.cjs").chromium.launch({...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"}),
      args: ["--allow-file-access-from-files"]});
    try { await run(browser); } finally { await browser.close(); }
  })().catch(e => { console.error(e); process.exitCode = 1; });
}
