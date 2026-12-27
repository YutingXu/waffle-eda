"use strict";
// Component Clearance while a saved project is edited: the online check reads the 3D models in the background, tells what it
// has not looked at yet in Problems and in the status bar, finds what Run DRC finds, and follows a moved part and its undo.
// Run: node tests/formats/browser-drc-bodies.cjs [folder for screenshots]
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {chromium} = require("../support/playwright.cjs");
const {createStaticServer} = require("../support/browser-app-server.cjs");
const {folderHost} = require("../support/browser-folder-host.cjs");
const {StepModel} = require("../support/step-model.cjs");
const ROOT = path.join(__dirname, "../.."), FIXTURE = path.join(ROOT, "tests/fixtures/mcad/native"), SHOTS = process.argv[2];
const cube = (size, at) => { const m = new StepModel(); m.product(m.shape([m.cube(size, at)]), "Body"); return m.text(); };

async function main() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "waffle-drc-bodies-"));
  const server = createStaticServer({root: path.join(ROOT, "app"), decode: true, requireFile: true});
  await new Promise(done => server.listen(0, "127.0.0.1", done));
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  const host = folderHost(browser, {url: "http://127.0.0.1:" + server.address().port + "/index.html"});
  fs.cpSync(FIXTURE, path.join(dir, "models"), {recursive: true});
  const manifest = path.join(dir, "models", "Board.waffle");
  // watch: from the start, what the status bar says of the board, and what is asked of the board's worker.
  const open = async watch => {
    host.pick(manifest);
    const s = await host.session();
    s.page.setDefaultTimeout(30000);
    await s.page.evaluate(watch => {
      window.said = []; window.asked = [];
      if (watch) {
        const label = document.querySelector("#status-problems .status-problems-label");
        new MutationObserver(() => { const row = WaffleNavHost.doc()?.kind + ": " + label.textContent; if (window.said.at(-1) !== row) window.said.push(row); }).observe(label, {childList: true, characterData: true, subtree: true});
        const post = Worker.prototype.postMessage;
        Worker.prototype.postMessage = function (m, ...rest) { if (m?.type === "drc") window.asked.push(m.operation); if (m?.type === "reset") window.asked.push("whole board"); if (m?.type === "models") window.asked.push("models " + m.rows.map(r => r.shape ? "shape" : "file")); return post.call(this, m, ...rest); };
      }
      WafflePower.setMode("always"); WaffleNavHost.act("open");
    }, watch);
    await s.page.waitForFunction(() => { const f = WaffleNavHost.folderProject?.(); return f?.hasPresented(f.activeId); });
    await s.page.evaluate(async () => {
      const H = WaffleNavHost, id = H.project().documents.find(d => d.kind === "pcb").id;
      H.selectDocument(id);
      while (!H.folderProject().hasPresented(id)) await new Promise(done => setTimeout(done, 20));
      await WaffleLazy.need(["WaffleDRCView", "WaffleRules"]);
    });
    return s;
  };
  // (an edit is recorded, and its check planned, with the frame after it)
  const frames = page => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  const settle = async page => frames(page).then(() => page.waitForFunction(() => WaffleDRCView.status() === null && !WaffleDRCView.unchecked()?.busy));
  const clearances = page => page.evaluate(() => WaffleChecks.violations({doc: WaffleNavHost.doc().id, source: "drc-net"}).map(v => v.raw).filter(v => v.type === "componentClearance").map(v => [v.id, v.otherId, v.actual, v.required].join()).sort());
  const full = page => page.evaluate(async () => {
    await WaffleLazy.need(["WaffleDRC", "WaffleCollision3D", "WafflePartModels", "WaffleSTEPJobs"]);
    const H = WaffleNavHost, d = H.doc(), P = H.project(), M = WafflePartModels;
    M.learn(await M.read(P, [d], H.folderProject(), {known: new Set()}), WaffleSTEPImport);
    return WaffleRules.drc(d, H.defs(), WaffleRules.stored(d, P), {project: P, types: ["componentClearance"]}).violations.map(v => [v.id, v.otherId, v.actual, v.required].join()).sort();
  });

  try {
    // R1 gets a model far larger than its footprint says, J1 comes near it, and the board gets a rule. Saved.
    let s = await open(false);
    const ids = await s.page.evaluate(async text => {
      await WaffleLazy.need(["WaffleCollision3D", "WaffleSTEP", "WaffleProjectRules"]);
      const H = WaffleNavHost, d = H.doc(), r1 = d.items.find(i => i.ref === "R1"), j1 = d.items.find(i => i.ref === "J1"), res = H.project().library.find(x => x.id === r1.def);
      const rules = structuredClone(WaffleRules.stored(d, H.project()) || WaffleRules.defaults());
      rules.list = [{id: "cc", type: "componentClearance", name: "Bodies", enabled: true, priority: 1, scope: {kind: "all"}, scope2: {kind: "all"}, gap: .5, vertical: .5}];
      H.edit(() => {
        res.model3d = {file: "tall.step", stepText: text, offset: [0, 0, 0], rotation: [0, 0, 0]};
        res.footprint.bodies3d = [];
        WaffleProjectRules.store(H.project(), d, rules);
        const box = WaffleCollision3D.bodies(d, new Map(H.project().library.map(x => [x.id, x])), {project: H.project()}).list.find(b => b.id === j1.id).box;
        j1.locked = false; j1.x += r1.x + 2.7 - box[0]; j1.y += r1.y + (box[1] + box[4]) / 2;
      }, "Model");
      return {r1: r1.id, j1: j1.id};
    }, cube(5, [-2.5, -2.5, 0]));
    const saved = await s.page.evaluate(async () => [await WaffleNavHost.saveProject({all: true}), document.getElementById("status").textContent]);
    assert.equal(saved[0], true, saved[1]);
    await s.close();

    // Opened again, nobody has edited yet: the model is read beside the check, once, and both say so.
    s = await open(true);
    const {page} = s;
    await page.evaluate(() => WaffleNavHost.act("show-problems"));
    await page.waitForFunction(() => WaffleDRCView.unchecked()?.busy);
    await page.waitForFunction(() => /Reading 1 3D model…|Checking 3D bodies…/.test(document.querySelector(".msg-empty")?.textContent));
    await settle(page);
    const near = await clearances(page);
    assert.equal(near.length, 1, "J1 is too near the model of R1");
    const {said, asked} = await page.evaluate(() => ({said, asked}));
    assert.ok(said.at(-1) === "pcb: 1 problem" && !said.includes("pcb: 0 problems"), "never clear before the bodies are judged: " + said);
    assert.deepEqual(asked.filter(x => x.startsWith("models")), ["models shape"], "the model came once, as a shape: " + asked);
    if (SHOTS) await page.screenshot({path: path.join(SHOTS, "found.png")});

    // Moved away, and back by undo.
    const move = (id, x) => page.evaluate(([id, x]) => { const H = WaffleNavHost; H.edit(() => { H.doc().items.find(i => i.id === id).x += x; }, "Move"); }, [id, x]);
    await move(ids.j1, 3);
    await settle(page);
    assert.deepEqual(await clearances(page), []);
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await settle(page);
    assert.deepEqual(await clearances(page), near);
    assert.deepEqual(await full(page), near, "what a full check finds");
    // Manual DRC says it once, and an edit after it takes it back.
    await page.evaluate(() => WaffleDRCView.run());
    assert.deepEqual(await clearances(page), near);
    await move(ids.j1, 3);
    await settle(page);
    assert.deepEqual(await clearances(page), []);
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await settle(page);
    await move(ids.j1, .05);
    await settle(page);
    assert.equal((await clearances(page)).length, 1);
    assert.equal(await page.evaluate(() => asked.filter(x => x === "models shape").length), 1, "the model is not read again");

    // A model that is away: said for good, not passed over.
    await page.evaluate(id => {
      const H = WaffleNavHost, def = H.project().library.find(x => x.id === H.doc().items.find(i => i.id === id).def);
      H.edit(() => { def.model3d = {file: "gone.step", stepText: "ISO-10303-21; nothing", offset: [0, 0, 0], rotation: [0, 0, 0]}; }, "Model");
    }, ids.r1);
    await settle(page);
    await page.evaluate(() => WaffleNavHost.act("show-problems"));
    assert.deepEqual(await page.evaluate(() => [document.querySelector(".msg-empty").textContent, document.querySelector("#status-problems .status-problems-label").textContent]),
      ["1 part not fully checked in 3D: run DRC for details", "Not fully checked"]);
    if (SHOTS) await page.screenshot({path: path.join(SHOTS, "partly.png")});

    // A folder that nobody has edited has no journal: its bodies are judged without sending the board a second time.
    await page.evaluate(() => {
      const P = WaffleNavHost.project();
      WaffleDRCView.setEnabled(false);
      WaffleUndoStore.reset(P);
      WaffleUndoStore.reconcile(P, () => {}); // (as a folder's load leaves it)
      asked.length = 0;
      WaffleDRCView.setEnabled(true);
    });
    await page.waitForFunction(() => asked.includes("bodies"));
    await settle(page);
    assert.deepEqual(await page.evaluate(() => [!!WaffleUndoStore.verifiedDocumentVersions(WaffleNavHost.doc(), WaffleNavHost.project()), asked.filter(x => x === "whole board").length]), [true, 1]);

    // Without the rule there is nothing to say, and nothing is asked.
    await page.evaluate(() => { const H = WaffleNavHost, d = H.doc(), rules = structuredClone(WaffleRules.stored(d, H.project())); rules.list = rules.list.filter(r => r.type !== "componentClearance"); H.edit(() => WaffleProjectRules.store(H.project(), d, rules), "Rules"); });
    await settle(page);
    await page.evaluate(() => { asked.length = 0; });
    await move(ids.j1, .05);
    await settle(page);
    await page.waitForTimeout(600);
    assert.deepEqual(await page.evaluate(() => [asked.includes("online"), asked.includes("bodies"), WaffleDRCView.unchecked()]), [true, false, null]);
    assert.deepEqual(s.errors, []);
    await s.close();
    console.log("ok - Component Clearance follows the edits of a saved project");
  } finally {
    await browser.close(); server.close(); fs.rmSync(dir, {recursive: true, force: true});
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
