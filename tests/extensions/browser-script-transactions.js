"use strict";
// Console scripts in the editor against a live copper refill: a derived change advances the render revision but not
// the design, so neither a transaction nor a read that waits on its module goes stale. Overlapping transactions each
// apply, a read-only script's empty transaction returns its result, and a project switch while a transaction waits
// refuses it.
// Run: node tests/extensions/browser-script-transactions.js (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict"), path = require("node:path");
const {pathToFileURL} = require("node:url");

module.exports = async function scriptTransactions(browser) {
  const page = await browser.newPage(), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(8000);
  try {
    await page.addInitScript(() => {if (top === self) localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.startPage": "never"}}));});
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    const {tracks, scripts, other} = await page.evaluate(async () => {
      const h = WaffleNavHost, project = name => Object.assign(WaffleParts.example(), {name});
      await h.openProject(project("Other"), {copy: true, dirty: false});
      await h.openProject(project("Scripts"), {copy: true, dirty: false, forceNewSlot: true});
      await h.selectDocument(h.project().documents.find(d => d.kind === "pcb").id);
      await WaffleLazy.need("WaffleExtensions");
      const id = name => h.projects().find(p => p.name === name).id;
      return {tracks: h.doc().items.filter(i => i.kind === "track").map(i => i.id), scripts: id("Scripts"), other: id("Other")};
    });
    // Runs a console script. When it logs "refill", a live copper refill lands; when it logs "switch", the project
    // `to` comes to the front.
    const run = (source, {write, to} = {}) => page.evaluate(async ({source, write, to}) => {
      const h = WaffleNavHost, before = {render: h.revision(), authored: h.authoredRevision()};
      const step = text => text === "refill" ? h.derive(() => {}, {source: "pours"}) : text === "switch" && h.activateProject(to);
      const r = await WaffleExtensions.runScript(source, {write, timeoutMs: 6000, onLog: (_, text) => step(text)});
      return {...r, render: h.revision() - before.render, authored: h.authoredRevision() - before.authored};
    }, {source, write, to});
    const x = id => page.evaluate(id => WaffleNavHost.doc().items.find(i => i.id === id).points[0][0], id);

    const moved = await x(tracks[0]);
    let r = await run(`return api.transaction("Move", async tx => {
      console.log("refill");
      await api.selection.get();
      tx.move(${JSON.stringify(tracks[0])}, 1, 0);
    });`);
    assert.equal(r.ok, true, r.error?.message);
    assert.equal(r.value.applied, 1, "a copper refill while the callback waits leaves the transaction current");
    assert.deepEqual([r.authored, r.render > r.authored], [1, true], "the refill advanced only the render revision");
    assert.equal(await x(tracks[0]), moved + 1);

    assert.equal(await page.evaluate(() => !globalThis.WaffleERC && WaffleLazy.modules().includes("WaffleERC")), true, "ERC is not loaded yet");
    r = await run(`const report = api.erc();
      console.log("refill");
      await report;`);
    assert.equal(r.ok, true, r.error?.message || "a copper refill while a read waits on its module");

    r = await run(`const ids = ${JSON.stringify(tracks.slice(1, 3))};
      return Promise.all(ids.map((id, n) => api.transaction("Move " + n, async tx => {
        for (let i = 0; i <= n; i++) await api.selection.get();
        tx.move(id, 1, 0);
      })));`);
    assert.deepEqual(r.value.map(t => t.applied), [1, 1], "overlapping transactions both apply");

    r = await run("return api.transaction(tx => 42)", {write: false});
    assert.deepEqual(r.value, {applied: 0, result: 42}, "a read-only script's empty transaction returns its result");

    const kept = await x(tracks[3]);
    r = await run(`return api.transaction("Late", async tx => {
      console.log("switch");
      while ((await api.project.info()).name === "Scripts");
      tx.move(${JSON.stringify(tracks[3])}, 1, 0);
    });`, {to: other});
    assert.deepEqual([r.value.applied, r.value.stale], [0, true], "a project switch while the callback waits refuses the transaction");
    await page.evaluate(id => WaffleNavHost.activateProject(id), scripts);
    assert.equal(await x(tracks[3]), kept);
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
  console.log("PASS script transactions survive a copper refill and overlap; a project switch underneath refuses them");
};

if (require.main === module)
  require("../support/standalone-chromium.cjs")({channel: "chrome"}, module.exports, error => {console.error(error); process.exitCode = 1;});
