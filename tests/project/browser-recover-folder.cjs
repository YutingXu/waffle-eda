"use strict";
// File › Recover and the drafts of project folders, in Chromium with the folders on disk (browser-folder-host.cjs) and
// the page's own private drafts. A window that crashes leaves its draft: Recover lists it with its project, its changes
// and its time, opens its folder and the offer follows. A folder that cannot be opened from here is said so and the draft
// stays. A draft an open window is writing is not listed, and only its offer says "another window". An ordinary
// project's snapshots are listed as before.
// SHOT=<file.png> saves the list there. Run: node tests/project/browser-recover-folder.cjs
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {chromium} = require("../support/playwright.cjs");
const {createStaticServer} = require("../support/browser-app-server.cjs");
const {folderHost} = require("../support/browser-folder-host.cjs");
const repo = path.resolve(__dirname, "../..");

require("../support/async-suite.cjs")(async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "waffle-recover-folder-")));
  const server = createStaticServer({root: path.join(repo, "app"), decode: true, requireFile: true});
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  const host = folderHost(browser, {url: "http://127.0.0.1:" + server.address().port + "/index.html", drafts: true});
  const dir = path.join(tmp, "Sensor"), manifest = path.join(dir, "Board.waffle"), all = [];
  fs.cpSync(path.join(repo, "mcp/examples/sensor-interface"), dir, {recursive: true});
  host.pick(manifest);
  host.recents.push(manifest);
  const start = async context => { const s = await host.session({context}); all.push(s); return s.page; };
  const presented = page => page.waitForFunction(() => { const f = WaffleNavHost.folderProject?.(); return f && f.hasPresented(f.activeId); }, null, {timeout: 30000});
  const open = async page => { await page.evaluate(() => { WafflePower.setMode("always"); WaffleNavHost.act("open"); }); await presented(page); };
  const edit = (page, id) => page.evaluate(async id => {
    const h = WaffleNavHost, board = h.folderProject().documents().find(d => d.kind === "pcb");
    await h.selectDocument(board.id);
    await h.folderProject().ensureDocument(board.id, {purpose: "test"});
    const doc = h.doc(), track = doc.items.find(i => i.kind === "track");
    h.edit(() => { doc.items.push({...structuredClone(track), id}); }, "Add track", null, {documents: [doc.id]});
    await h.folderProject().flushDrafts();
  }, id);
  const has = (page, id) => page.evaluate(id => WaffleNavHost.project().documents.some(d => d.items?.some(i => i.id === id)), id);
  const crash = async page => {
    const gone = page.waitForEvent("crash");
    (await page.context().newCDPSession(page)).send("Page.crash").catch(() => {});
    await gone;
  };
  const dialog = (page, title) => page.locator("dialog[open]").filter({has: page.getByRole("heading", {name: title, exact: true})});
  const recover = async page => { await page.evaluate(() => { WaffleNavHost.act("recover"); }); const d = dialog(page, "Recover"); await d.waitFor(); await d.locator(".ui-row, .ui-empty").first().waitFor(); return d; };
  const answer = async (page, label) => {
    const d = dialog(page, "Recover private draft");
    await d.waitFor();
    const text = await d.textContent();
    await d.getByRole("button", {name: label, exact: true}).click();
    await d.waitFor({state: "detached"});
    return text;
  };
  try {
    // Nothing at all, then a crash.
    const first = await start(), context = first.context();
    let d = await recover(first);
    assert.match(await d.textContent(), /No snapshots yet/, "a profile with nothing says so");
    await d.getByRole("button", {name: "Close", exact: true}).last().click();
    await open(first);
    await edit(first, "lost-1");

    // While that window lives its draft is its own: another window lists nothing, and says the folder is open there.
    const second = await start(context);
    d = await recover(second);
    assert.equal(await d.locator(".ui-row").count(), 0, "a draft an open window is writing is not listed");
    assert.match(await d.textContent(), /Nothing to recover/, "with a folder open, the list does not say that nothing is kept");
    await d.getByRole("button", {name: "Close", exact: true}).last().click();
    await open(second);
    assert.match(await answer(second, "Keep for later"), /unsaved changes from another window\. .*Draft recorded today at/);
    await second.close();
    await crash(first);

    // Another window, with the folder in the recent list but not readable, then readable.
    const third = await start(context);
    host.refuse = "Permission was refused.";
    d = await recover(third);
    const row = d.locator(".ui-row");
    assert.equal(await row.count(), 1, "the crashed window's draft is listed");
    assert.match(await row.textContent(), /Sensor interface.*Sensor board/, "with its project and what changed");
    if (process.env.SHOT) await third.screenshot({path: process.env.SHOT});
    const press = async label => { await row.hover(); await row.getByRole("button", {name: label, exact: true}).click(); };
    await press("Open project");
    await d.getByText(/could not open the folder of “Sensor interface”\. The draft is kept\. .*Permission was refused\./).waitFor();
    if (process.env.SHOT) await third.screenshot({path: process.env.SHOT.replace(".png", "-refused.png")});
    host.refuse = null;
    host.recents.length = 0;
    await press("Open project");
    await d.getByText(/cannot reach the folder of “Sensor interface” from here\. Open it with File › Open/).waitFor();
    assert.equal(await row.count(), 1, "a folder that cannot be opened keeps its draft");
    // A copy of the folder has the same project ID and is not the draft's folder.
    const copy = path.join(tmp, "Copy");
    fs.cpSync(dir, copy, {recursive: true});
    host.recents.push(path.join(copy, "Board.waffle"));
    await press("Open project");
    await d.getByText(/cannot reach the folder/).waitFor();
    assert.equal(await third.evaluate(() => !!WaffleNavHost.folderProject()), false, "a copy of the folder is not opened in its place");
    host.recents.push(manifest);
    await press("Open project");
    await presented(third);
    const text = await answer(third, "Keep for later");
    assert.match(text, /unsaved changes from when the project was last open\. .*Draft recorded today at/);
    assert.doesNotMatch(text, /another window/);

    // Kept for later: the project is open here now, and Recover asks again.
    assert.equal(await has(third, "lost-1"), false);
    d = await recover(third);
    await press("Open project");
    await answer(third, "Restore draft");
    await third.waitForFunction(() => WaffleNavHost.isDirty());
    assert.equal(await has(third, "lost-1"), true, "the draft's edit is back");

    // Open in one window with a crashed window's draft: another window says where to go.
    await third.evaluate(() => WaffleNavHost.folderProject().flushDrafts());
    const fourth = await start(context);
    d = await recover(fourth);
    const listed = d.locator(".ui-row");
    assert.equal(await listed.count(), 1, "the recovered draft stays until a save covers it");
    await listed.hover();
    await listed.getByRole("button", {name: "Open project", exact: true}).click();
    await d.getByText(/Close “Sensor interface” in its other window, then open it here\. The draft is kept\./).waitFor();

    // Discard asks first.
    const discard = async label => {
      await listed.hover();
      await listed.getByRole("button", {name: "Discard draft", exact: true}).click();
      await dialog(fourth, "Discard draft").getByRole("button", {name: label, exact: true}).click();
    };
    await discard("Cancel");
    assert.equal(await listed.count(), 1);
    await discard("Discard draft");
    await listed.waitFor({state: "detached"});
    await fourth.close();

    // An ordinary project: its snapshots, as before.
    const plain = await start();
    await plain.evaluate(async () => {
      const h = WaffleNavHost;
      await h.replaceProject(Waffle.project("Plain", []), {force: true});
      h.edit(() => { h.project().notes = "edited"; }, "Edit", null, h.touchedAll);
      await WaffleAutosave.flush();
    });
    d = await recover(plain);
    await d.getByRole("button", {name: "Restore", exact: true}).first().waitFor({state: "attached"});
    assert.match(await d.textContent(), /Plain \(open\)/);
    assert.doesNotMatch(await d.textContent(), /project folders|No snapshots yet/);
    for (const {errors} of all) assert.deepEqual(errors, []);
    console.log("browser-recover-folder: ok");
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});
