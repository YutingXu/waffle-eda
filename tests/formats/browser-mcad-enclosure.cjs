"use strict";
// An enclosure in a project folder, opened again in a fresh window of the real app in Chromium: the DRC and a release
// read it from the project's imports before the MCAD panel is ever opened, and the panel shows it where it was placed.
// Run: node tests/formats/browser-mcad-enclosure.cjs
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {chromium} = require("../support/playwright.cjs"), {createStaticServer} = require("../support/browser-app-server.cjs"), {folderHost} = require("../support/browser-folder-host.cjs");
const repo = path.resolve(__dirname, "../..");

require("../support/async-suite.cjs")(async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "waffle-enclosure-"))), manifest = path.join(tmp, "Board.waffle");
  const server = createStaticServer({root: path.join(repo, "app"), decode: true, requireFile: true});
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  try {
    fs.cpSync(path.join(repo, "tests/fixtures/mcad/native"), tmp, {recursive: true});
    const host = folderHost(browser, {url: "http://127.0.0.1:" + server.address().port + "/index.html"});
    const open = async () => {
      host.pick(manifest);
      const s = await host.session();
      await s.page.evaluate(() => { WafflePower.setMode("always"); WaffleNavHost.act("open"); });
      await s.page.waitForFunction(() => { const f = WaffleNavHost.folderProject?.(); return f && f.hasPresented(f.activeId); }, null, {timeout: 30000});
      await s.page.evaluate(async () => {
        const H = WaffleNavHost, d = H.project().documents.find(d => d.kind === "pcb");
        H.selectDocument(d.id);
        while (!H.folderProject().hasPresented(d.id)) await new Promise(r => setTimeout(r, 20));
      });
      return s;
    };
    // Larger than the 2 MB that the board once held as text.
    const tray = fs.readFileSync(path.join(repo, "tests/fixtures/mcad/tray.step"), "utf8").replace("DATA;", "DATA;\n" + ("/* " + "x".repeat(1000) + " */\n").repeat(2200));
    {
      const {page, errors, close} = await open();
      const status = await page.evaluate(async text => {
        await WaffleLazy.need(["WaffleMCADPanel", "WaffleMCADStep"]);
        const H = WaffleNavHost, show = H.showImportReport;
        // The record keeps what a project folder can hold: the source file and what it belongs to.
        H.showImportReport = (result, ...rest) => { delete result.provenance.mechanical; return show.call(H, result, ...rest); };
        globalThis.WaffleIO = {...WaffleIO, pickFile: async () => new File([text], "tray.step")};
        await WaffleMCADPanel.importEnclosure();
        const said = document.getElementById("status").textContent, d = H.project().documents.find(d => d.kind === "pcb");
        H.edit(() => { Object.assign(WaffleMCAD.store(d).enclosure, {offset: [0, 0, -0.25], gap: 2}); }, "Place", [{doc: d, items: [], fields: ["mcad"]}]);
        if (!await H.saveProject({all: true})) throw Error(document.getElementById("status").textContent);
        await H.folderProject().flushDrafts();
        return said;
      }, tray);
      assert.match(status, /^Enclosure tray\.step · \d+ triangles\.$/);
      assert.deepEqual(errors, []); await close();
    }
    const {page, errors, close} = await open();
    const r = await page.evaluate(async () => {
      const H = WaffleNavHost, d = H.doc();
      const before = !!globalThis.WaffleMCADStep?.current(d);
      const drc = await WaffleDRCView.run();
      return {before, notes: drc.notes.filter(n => /nclosure/.test(n)), hits: drc.violations.filter(v => v.ruleId === "enclosure-clearance").length, box: WaffleMCADStep.current(d).bbox};
    });
    assert.equal(r.before, false); assert.deepEqual(r.notes, []); assert.ok(r.hits > 0, "the DRC checks the enclosure"); assert.equal(+r.box[2].toFixed(3), -3.25);
    const panel = await page.evaluate(async () => {
      const text = () => [...document.querySelectorAll(".panel-mcad .mcad-note, .panel-mcad button")].map(n => n.textContent).join("|"), idle = () => new Promise(r => setTimeout(r, 200));
      await WaffleLazy.need("WaffleMCADPanel"); WaffleMCADPanel.toggle(true); await idle();
      const shown = text(), d = WaffleNavHost.doc();
      WaffleMCADPanel.toggle(false);
      WaffleMCADStep.attach(d, null); d.mcad.enclosure.digest = "0".repeat(16);
      WaffleMCADPanel.toggle(true); await idle();
      return [shown, text(), document.getElementById("status").textContent];
    });
    assert.match(panel[0], /tray\.step · \d+ triangles/); assert.match(panel[1], /its STEP file is not in this project\|Import Enclosure…/); assert.match(panel[2], /Import it again/);
    assert.deepEqual(errors, []); await close();
    // A release's own check in the background.
    const s = await open();
    const release = await s.page.evaluate(async () => {
      for (const name of ["WaffleOutputJobs", "WaffleReleaseUI"]) await WaffleLazy.need(name);
      const p = WaffleNavHost.project(), W = WaffleReleaseSession.open();
      const {checks} = await W.check(p, WaffleOutputJobs.resolve(p, "Full release", {}), {git: {available: false}}).done.finally(() => W.close());
      return checks.find(c => c.id === "drc").items.map(i => i.text);
    });
    assert.ok(release.some(t => /nclosure/.test(t)), "the release checks the enclosure: " + release);
    assert.deepEqual(s.errors, []); await s.close();
    console.log("PASS a saved enclosure is read again by the DRC, a release and the MCAD panel of a fresh window");
  } finally { await browser.close(); server.close(); fs.rmSync(tmp, {recursive: true, force: true}); }
});
