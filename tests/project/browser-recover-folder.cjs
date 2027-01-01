"use strict";
// File › Recover and the drafts of project folders, in Chromium with the folders on disk (browser-folder-host.cjs) and
// the page's own private drafts. A window that crashes leaves its draft: Recover lists it with its project, its changes
// and its time, opens its folder and the offer follows. A folder that cannot be opened from here is said so and the draft
// stays. A draft an open window is writing is not listed, and only its offer says "another window". An ordinary
// project's snapshots are listed as before. A draft restored, not saved and lost again is in the later draft: only that
// one is offered, the newest first, and the earlier one is still there when the later one is undone or discarded.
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
  // (A board of over a megabyte: its drafts are the saved file, in parts, and the edits.)
  const boardFile = path.join(dir, "Sensor board.wpcb"), board = fs.readFileSync(boardFile, "utf8").split("\n");
  const at = board.findIndex(line => line.includes('"kind":"track"')), track = JSON.parse(board[at]);
  board.splice(at, 0, ...Array.from({length: 7000}, (_, i) => JSON.stringify({...track, id: "history-0" + String(i).padStart(12, "0")})));
  fs.writeFileSync(boardFile, board.join("\n"));
  host.pick(manifest);
  host.recents.push(manifest);
  // (A later window's draft sorts after an earlier one's by its random name too, so an order seen here was chosen.)
  const start = async context => {
    const s = await host.session({context});
    all.push(s);
    await s.page.evaluate(n => { const random = crypto.randomUUID.bind(crypto); crypto.randomUUID = () => n + random().slice(1); }, all.length.toString(16));
    return s.page;
  };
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
    assert.match(await answer(second, "Keep for later"), /unsaved changes from another window\. .*Draft recorded \d+:\d\d [AP]M\./);
    await second.close();
    await crash(first);

    // Another window, with the folder in the recent list but not readable, then readable.
    const third = await start(context);
    host.refuse = "Permission was refused.";
    d = await recover(third);
    const row = d.locator(".ui-row");
    assert.equal(await row.count(), 1, "the crashed window's draft is listed");
    assert.match(await row.textContent(), /Sensor interface.*Sensor board/, "with its project and what changed");
    assert.match(await d.textContent(), /Waffle keeps a draft of unsaved changes until you save them or discard the draft\./);
    assert.doesNotMatch(await d.textContent(), /snapshot/i, "with drafts alone, the window says and offers nothing about snapshots");
    if (process.env.SHOT) await third.screenshot({path: process.env.SHOT});
    const press = async label => { await row.hover(); await row.getByRole("button", {name: label, exact: true}).click(); };
    await press("Open project");
    await d.getByText(/could not open the folder of “Sensor interface”\. The draft is kept\. .*Permission was refused\./).waitFor();
    if (process.env.SHOT) await third.screenshot({path: process.env.SHOT.replace(".png", "-refused.png")});
    host.refuse = null;
    host.recents.length = 0;
    await press("Open project");
    await d.getByText(/does not know where the folder of “Sensor interface” is\. Open it with File › Open .* put it back from the Trash/).waitFor();
    assert.equal(await row.count(), 1, "a folder that cannot be opened keeps its draft");
    // A copy of the folder has the same project ID and is not the draft's folder.
    const copy = path.join(tmp, "Copy");
    fs.cpSync(dir, copy, {recursive: true});
    host.recents.push(path.join(copy, "Board.waffle"));
    const grants = host.opened.size;
    await d.locator(".ui-notice").evaluate(n => n.remove());
    await press("Open project");
    await d.getByText(/does not know where the folder/).waitFor();
    assert.equal(host.opened.size, grants, "a folder looked at and not opened is let go");
    assert.equal(await third.evaluate(() => !!WaffleNavHost.folderProject()), false, "a copy of the folder is not opened in its place");
    // (Nor does a recent project that does not open keep the draft's folder from being found.)
    await third.evaluate(() => {
      const {openRecent} = WaffleHost;
      WaffleHost.openRecent = async (entry, options) => { if (entry.path.includes("/Copy/")) throw Error("The disk is gone."); return openRecent(entry, options); };
    });
    host.recents.push(manifest);
    await press("Open project");
    await presented(third);
    const text = await answer(third, "Keep for later");
    assert.match(text, /unsaved changes from when the project was last open\. .*Draft recorded \d+:\d\d [AP]M\./);
    assert.doesNotMatch(text, /another window/);

    // Open in one window with a crashed window's draft: another window says where to go.
    const fourth = await start(context);
    d = await recover(fourth);
    const listed = d.locator(".ui-row"), say = async label => { await listed.first().hover(); await listed.first().getByRole("button", {name: label, exact: true}).click(); };
    assert.equal(await listed.count(), 1);
    await say("Open project");
    await d.getByText(/Close “Sensor interface” in its other window, then open it here\. The draft is kept\./).waitFor();

    // Discard asks first.
    await say("Discard draft…");
    await dialog(fourth, "Discard the draft of “Sensor interface”?").getByRole("button", {name: "Cancel", exact: true}).click();
    assert.equal(await listed.count(), 1);
    await fourth.close();

    // Kept for later: the project is open here now, and Recover asks again.
    assert.equal(await has(third, "lost-1"), false);
    d = await recover(third);
    await press("Open project");
    await answer(third, "Restore draft");
    await third.waitForFunction(() => WaffleNavHost.isDirty());
    assert.equal(await has(third, "lost-1"), true, "the draft's edit is back");
    d = await recover(third);
    await press("Open project");
    await third.locator("#status").filter({hasText: "The changes of this draft are already in the project."}).waitFor();

    // Restored, not saved, edited further and lost again: the later draft has it all, and is the one offered.
    const drafts = page => page.evaluate(async () => (await WaffleFolderDrafts.storage.list()).length);
    const settled = page => page.waitForFunction(() => WaffleNavHost.folderProject().workspaceRecoveryReady && !document.querySelector("dialog[open]"));
    await third.evaluate(() => {
      const {put} = IDBObjectStore.prototype;
      let now = 0;
      globalThis.putsAtOnce = 0;
      IDBObjectStore.prototype.put = function (...args) {
        if (!now++) queueMicrotask(() => { now = 0; });
        globalThis.putsAtOnce = Math.max(globalThis.putsAtOnce, now);
        return put.apply(this, args);
      };
    });
    await edit(third, "lost-2");
    assert.ok(await third.evaluate(() => globalThis.putsAtOnce) <= 2, "the page puts a draft into the store piece by piece");
    assert.ok(await third.evaluate(async () => {
      const heads = await WaffleFolderDrafts.storage.list(), drafts = await Promise.all(heads.map(WaffleFolderDrafts.storage.read));
      return drafts.every(d => d.originals.every(o => o.bytes.buffer.byteLength <= 1 << 20));
    }), "a part of the board is stored without the rest of it");
    assert.deepEqual(await third.evaluate(async () => (await WaffleFolderDrafts.storage.list()).map(h => [h.version, h.assets.filter(key => key.startsWith("base/")).length > 1])),
      [[2, true], [2, true]], "the drafts keep the saved board once, in parts, and the edits");
    await crash(third);
    const fifth = await start(context);
    d = await recover(fifth);
    assert.equal(await d.locator(".ui-row").count(), 1, "one crashed piece of work is listed once");
    await d.getByRole("button", {name: "Close", exact: true}).last().click();
    await open(fifth);
    await answer(fifth, "Restore draft");
    await settled(fifth);
    assert.deepEqual([await has(fifth, "lost-1"), await has(fifth, "lost-2")], [true, true], "the first draft offered is the latest");
    assert.equal(await drafts(fifth), 2, "both drafts stay until a save");

    // Restoring undone, other work done, and lost: what was undone is in no later draft, so it is offered too, after the newest.
    assert.deepEqual(await fifth.evaluate(async () => {
      const left = async () => (await WaffleNavHost.folderProject().listDrafts()).length, seen = [await left()];
      for (const step of [-1, 1]) { WaffleNavHost.historyGo(step); seen.push(await left()); }
      const h = WaffleNavHost, board = h.project().documents.find(d => d.kind === "pcb").id;
      await WaffleFolderProjectUI.revertOwner(h.folderProject(), board, h);
      seen.push(await left());
      return seen;
    }), [0, 1, 0, 1], "Undo gives the draft back to be offered, Redo takes it in again, and discarding the board's changes gives it back");
    assert.equal(await has(fifth, "lost-1"), false);
    await edit(fifth, "other");
    await crash(fifth);
    const sixth = await start(context);
    d = await recover(sixth);
    const rows = d.locator(".ui-row");
    assert.equal(await rows.count(), 2);
    await d.getByRole("button", {name: "Close", exact: true}).last().click();
    await open(sixth);
    await answer(sixth, "Keep for later");
    await answer(sixth, "Discard draft");
    // With the later draft gone, the earlier one is the only copy of its work: it is offered now.
    await answer(sixth, "Restore draft");
    await settled(sixth);
    assert.deepEqual([await has(sixth, "lost-1"), await has(sixth, "lost-2"), await has(sixth, "other")], [true, false, false]);
    const save = page => page.evaluate(async () => { await WaffleNavHost.saveProject({all: true}); await WaffleNavHost.folderProject().flushDrafts(); });
    await sixth.evaluate(() => WaffleNavHost.historyGo(-1));
    await edit(sixth, "after");
    await save(sixth);
    assert.equal(await drafts(sixth), 2, "a save retires no draft whose restoring was undone");
    d = await recover(sixth);
    for (let left = 1; left >= 0; left--) {
      await rows.first().hover();
      await rows.first().getByRole("button", {name: "Discard draft…", exact: true}).click();
      await dialog(sixth, "Discard the draft of “Sensor interface”?").getByRole("button", {name: "Discard draft", exact: true}).click();
      await rows.nth(left).waitFor({state: "detached"});
      assert.equal(await drafts(sixth), left);
    }

    // Lost, restored, lost again, restored and saved: the save retires both drafts.
    await d.getByRole("button", {name: "Close", exact: true}).last().click();
    await edit(sixth, "lost-3");
    await crash(sixth);
    for (const id of ["lost-4", null]) {
      const next = await start(context);
      await open(next);
      await answer(next, "Restore draft");
      await settled(next);
      if (id) { await edit(next, id); await crash(next); continue; }
      assert.deepEqual([await drafts(next), await has(next, "lost-3"), await has(next, "lost-4")], [2, true, true]);
      await save(next);
      assert.equal(await drafts(next), 0, "a save retires the draft it holds and the one that draft had restored");
    }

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
    assert.equal(await d.getByRole("button", {name: "Delete all snapshots…", exact: true}).count(), 1);
    await d.getByRole("button", {name: "Close", exact: true}).last().click();

    // Many drafts: why a folder did not open is in view.
    await plain.evaluate(async () => {
      await WaffleLazy.need("WaffleFolderDrafts");
      for (let i = 0; i < 30; i++) await WaffleFolderDrafts.storage.write(JSON.stringify(["gone", "p" + i]), "w" + i, undefined,
        {version: 1, scope: JSON.stringify(["gone", "p" + i]), writer: "w" + i, stamp: "s", name: "Project " + i, rows: [], assets: [], written: Date.now() - i});
    });
    d = await recover(plain);
    const many = d.locator(".ui-row").filter({hasText: "Project 0"});
    await many.hover();
    await many.getByRole("button", {name: "Open project", exact: true}).click();
    await d.locator(".ui-notice").waitFor();
    // (all of it but the part of a pixel that a scroll position, a whole number, cannot give)
    assert.equal(await d.locator(".ui-notice").evaluate(n => new Promise(resolve =>
      new IntersectionObserver(([seen]) => resolve(seen.boundingClientRect.height - seen.intersectionRect.height < 1)).observe(n))), true);

    // A failure on the way is said: the recent projects cannot be read, and which drafts other windows write is not known.
    await plain.evaluate(() => { WaffleHost.linkRecentProjects = async () => { throw Error("The recent projects cannot be read."); }; });
    await many.hover();
    await many.getByRole("button", {name: "Open project", exact: true}).click();
    await d.getByText(/could not open the folder of “Project 0”\. The draft is kept\. The recent projects cannot be read\./).waitFor();
    await d.getByRole("button", {name: "Close", exact: true}).last().click();
    await plain.evaluate(() => { navigator.locks.query = async () => { throw Error("No answer."); }; });
    d = await recover(plain);
    await d.getByText(/The drafts of project folders could not be listed\. .*No answer\./).waitFor();
    assert.equal(await d.getByText("Project 0").count(), 0, "a draft that another window may be writing is not offered");
    assert.equal(await d.getByRole("button", {name: "Restore", exact: true}).count() > 0, true, "the snapshots are listed all the same");
    await d.getByRole("button", {name: "Close", exact: true}).last().click();
    await plain.evaluate(() => { WaffleFolderDrafts.storage.list = async () => { throw Error("The store is damaged."); }; });
    d = await recover(plain);
    await d.getByText(/could not be listed\. .*The store is damaged\./).waitFor();
    assert.equal(await d.getByRole("button", {name: "Restore", exact: true}).count() > 0, true, "and when the drafts of imports cannot be listed either");

    // A document given up while its draft was made: the store keeps no row and no part that the header does not list.
    assert.deepEqual(await plain.evaluate(async () => {
      const {storage} = WaffleFolderDrafts, head = (stamp, ids) => ({version: 1, scope: "s", writer: "w", stamp, rows: ids.map(id => ({id})), assets: [], written: 1});
      const parts = [0, 1, 2].map(i => ({key: "base/x/" + i, bytes: new Uint8Array(10)}));
      await storage.write("s", "w", undefined, head("1", ["sheet"]), [{id: "sheet"}]);
      await storage.write("s", "w", "1", head("2", ["sheet"]), [{id: "board"}, {id: "part"}], parts);
      const {rows, originals} = await storage.read(head("2", ["sheet"]));
      return [rows.map(r => r.id), originals.length];
    }), [["sheet"], 0]);
    for (const {errors} of all) assert.deepEqual(errors, []);
    console.log("browser-recover-folder: ok");
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});
