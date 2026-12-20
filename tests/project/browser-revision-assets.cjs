"use strict";
// A revision's snapshot is the whole design as a save would leave it (fourth pass on #577). Real app in Chromium, with
// the folder grants on disk (tests/support/browser-folder-host.cjs):
//  - a pasted image (a staged attachment, not yet in the folder) that is released and then deleted from the design
//    before any save is written by the next save: after a reopen the revision is available and compares correctly;
//  - a member of a kind this build does not know (future: a waveform from a newer Waffle) is in the snapshot's files
//    byte for byte, by its saved bytes.
// Run: node tests/project/browser-revision-assets.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {createHash} = require("node:crypto");
const {chromium} = require("../support/playwright.cjs");
const {createStaticServer} = require("../support/browser-app-server.cjs");
const {folderHost} = require("../support/browser-folder-host.cjs");

const repo = path.resolve(__dirname, "../..");
const LOGO = Buffer.from("89504e470d0a1a0a0000000d4948445200000001000000010806000000001f15c4890000000d4944415478da63f8ffff3f0005fe02fea735819e0000000049454e44ae426082", "hex");

require("../support/async-suite.cjs")(async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "waffle-revision-assets-")));
  const server = createStaticServer({root: path.join(repo, "app"), decode: true, requireFile: true});
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  const host = folderHost(browser, {url: "http://127.0.0.1:" + server.address().port + "/index.html"});
  const sessions = [];
  const open = async manifest => {
    host.pick(manifest);
    const s = await host.session();
    sessions.push(s);
    await s.page.evaluate(() => { WafflePower.setMode("always"); WaffleNavHost.act("open"); });
    await s.page.waitForFunction(() => { const f = WaffleNavHost.folderProject?.(); return f && f.hasPresented(f.activeId); }, null, {timeout: 30000});
    await s.page.evaluate(() => WaffleNavHost.requireProjectClosure({purpose: "release"}));
    return s.page;
  };
  const act = (page, action) => page.evaluate(async action => {
    const deps = WaffleLazy.forAction(action, WaffleNavHost.doc()?.kind);
    if (deps) await WaffleLazy.need(deps);
    WaffleNavHost.act(action);
  }, action);
  const saveAll = async page => {
    await act(page, "save-all");
    await page.waitForFunction(() => { const f = WaffleNavHost.folderProject(); return !f.dirty && !f.pendingSave; }, null, {timeout: 60000});
  };
  const revisions = page => page.locator("dialog.revisions-dialog[open]");
  const close = async page => { await page.keyboard.press("Escape"); await revisions(page).waitFor({state: "detached"}); };
  try {
    // ---- a pasted image, released, then deleted before any save
    {
      const dir = path.join(tmp, "sensor"), manifest = path.join(dir, "Sensor.waffle");
      fs.cpSync(path.join(repo, "mcp/examples/sensor-interface"), dir, {recursive: true});
      fs.renameSync(path.join(dir, "Board.waffle"), manifest);
      let page = await open(manifest);
      const asset = await page.evaluate(async logo => {
        const h = WaffleNavHost, f = h.folderProject(), sheet = h.project().documents.find(d => d.kind === "schematic");
        const bytes = Uint8Array.from(atob(logo), c => c.charCodeAt(0));
        const staged = await WaffleHost.notebookTransfer({grant: f.grant, ownerId: sheet.id, file: new File([bytes], "logo.png", {type: "image/png"}), mediaType: "image/png"});
        f.stageAttachment(staged);
        h.edit(() => { sheet.items.push({id: "pasted-logo", kind: "image", x: 10, y: 10, w: 5, h: 5, asset: {...staged.assetRef}, name: "logo.png"}); }, "Paste", [{doc: sheet, items: []}]);
        return staged.assetRef;
      }, LOGO.toString("base64"));
      assert.equal(asset.sha256, createHash("sha256").update(LOGO).digest("hex"));
      await act(page, "revisions");
      await revisions(page).getByRole("button", {name: "Start Rev A", exact: true}).click();
      await revisions(page).getByRole("button", {name: "Release Rev A…", exact: true}).click();
      await revisions(page).locator("#rev-outputs").uncheck();
      await revisions(page).getByRole("button", {name: "Run checks", exact: true}).click();
      await revisions(page).getByRole("button", {name: "Run checks again"}).waitFor({timeout: 180000});
      for (const why of await revisions(page).getByRole("textbox", {name: /^Reason to release despite/}).all()) await why.fill("Bench board");
      await revisions(page).getByRole("button", {name: "Release Rev A", exact: true}).click();
      await page.waitForFunction(() => WaffleNavHost.project().revisions?.length === 1, null, {timeout: 120000});
      assert.deepEqual(await page.evaluate(() => WaffleNavHost.project().revisions[0].assets.map(a => a.sha256)), [asset.sha256], "Rev A names the pasted image");
      await page.keyboard.press("Escape");
      await revisions(page).getByRole("button", {name: "New revision from A", exact: true}).click();
      await page.waitForFunction(() => WaffleNavHost.project().revision?.letter === "B");
      await close(page);
      await page.evaluate(() => { const h = WaffleNavHost, sheet = h.project().documents.find(d => d.kind === "schematic"), logo = sheet.items.find(i => i.id === "pasted-logo");
        h.edit(() => { sheet.items.splice(sheet.items.indexOf(logo), 1); }, "Delete", [{doc: sheet, items: [logo]}]); });
      await saveAll(page);
      assert.deepEqual(fs.readFileSync(path.join(dir, "assets", asset.sha256)), LOGO, "the save wrote the image Rev A names");
      page = await open(manifest);
      const reopened = await page.evaluate(async () => {
        const h = WaffleNavHost, R = WaffleRevisions;
        await h.requireRevisions();
        await WaffleLazy.need("WaffleDiff");
        const c = R.compare(h.project(), "A", "working", {working: await h.designFiles()});
        const d = WaffleDiff.compare(c.before, c.after, {validate: false, geometry: false});
        return {unavailable: h.project().revisionsUnavailable || [], logo: c.before.documents.find(x => x.kind === "schematic").items.some(i => i.id === "pasted-logo"), changes: d.summary.total};
      });
      assert.deepEqual(reopened.unavailable, [], "Rev A is available");
      assert.ok(reopened.logo && reopened.changes > 0, "and compares with the image it was released with");
    }
    // ---- a member of a kind this build does not know
    {
      const dir = path.join(tmp, "future");
      fs.cpSync(path.join(repo, "tests/fixtures/format-2/future"), dir, {recursive: true});
      const manifest = path.join(dir, fs.readdirSync(dir).find(f => f.endsWith(".waffle")));
      const page = await open(manifest);
      const files = await page.evaluate(async () => (await WaffleNavHost.designFiles()).files.map(f => [f.path, btoa(String.fromCharCode(...f.bytes))]));
      const wave = fs.readdirSync(dir).find(f => f.endsWith(".wwave"));
      assert.ok(wave, "the fixture holds a waveform");
      const held = new Map(files);
      assert.deepEqual(Buffer.from(held.get(wave), "base64"), fs.readFileSync(path.join(dir, wave)), "the snapshot carries it byte for byte");
      for (const f of fs.readdirSync(dir).filter(f => /\.(wsch|wpcb|wdraw|wwave)$/.test(f))) assert.ok(held.has(f), "and every member: " + f);
    }
    for (const x of sessions) assert.deepEqual(x.errors, [], "no page errors");
    console.log("browser-revision-assets: ok");
  } finally {
    for (const x of sessions) await x.close().catch(() => {});
    await browser.close();
    server.close();
    fs.rmSync(tmp, {recursive: true, force: true});
  }
}, {exit: true});
