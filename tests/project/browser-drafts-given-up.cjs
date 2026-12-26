"use strict";
// A restored draft whose work a window then gives up, in Chromium with the folder on disk (browser-folder-host.cjs) and
// the page's own private drafts. The later draft no longer has that work, so the earlier one is offered again and a save
// keeps it: after Use disk version for a document and for the project's settings, and after discarding a document's
// changes while it changed on disk. A later draft that is damaged is refused, and the one it had restored is offered.
// Run: node tests/project/browser-drafts-given-up.cjs
const assert = require("node:assert/strict"), fs = require("node:fs"), os = require("node:os"), path = require("node:path");
const {chromium} = require("../support/playwright.cjs");
const {createStaticServer} = require("../support/browser-app-server.cjs");
const {folderHost} = require("../support/browser-folder-host.cjs");
const repo = path.resolve(__dirname, "../..");

require("../support/async-suite.cjs")(async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "waffle-drafts-given-up-")));
  const server = createStaticServer({root: path.join(repo, "app"), decode: true, requireFile: true});
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  const host = folderHost(browser, {url: "http://127.0.0.1:" + server.address().port + "/index.html", drafts: true}), all = [];
  const start = async context => {
    const s = await host.session({context}), page = s.page;
    all.push(s);
    await page.evaluate(() => { WafflePower.setMode("always"); WaffleNavHost.act("open"); });
    await page.waitForFunction(() => { const f = WaffleNavHost.folderProject?.(); return f && f.hasPresented(f.activeId); }, null, {timeout: 30000});
    return s;
  };
  // A wire on the sheet, a track on the board, or the project's notes.
  const edit = (page, what) => page.evaluate(async what => {
    const h = WaffleNavHost, f = h.folderProject();
    if (what === "notes") h.edit(() => { h.project().notes = "mine"; }, "Edit", null, h.touchedAll);
    else {
      const {id} = f.documents().find(d => d.kind === what);
      await h.selectDocument(id);
      await f.ensureDocument(id, {purpose: "test"});
      const doc = h.doc(), like = doc.items.find(i => i.kind === (what === "pcb" ? "track" : "wire"));
      h.edit(() => { doc.items.push({...structuredClone(like), id: "mine-" + what}); }, "Add", null, {documents: [id]});
    }
    await f.flushDrafts({required: true});
  }, what);
  const mine = page => page.evaluate(async () => {
    const f = WaffleNavHost.folderProject(), p = WaffleNavHost.project();
    for (const d of f.documents()) await f.ensureDocument(d.id, {purpose: "test"});
    return [...p.documents.flatMap(d => d.items || []).map(i => i.id).filter(id => id.startsWith("mine-")).map(id => id.slice(5)), ...(p.notes === "mine" ? ["notes"] : [])].sort();
  });
  const crash = async page => {
    const gone = page.waitForEvent("crash");
    (await page.context().newCDPSession(page)).send("Page.crash").catch(() => {});
    await gone;
  };
  const answer = async (page, title, label) => {
    const d = page.locator("dialog[open]").filter({has: page.getByRole("heading", {name: title, exact: true})});
    await d.waitFor();
    await d.getByRole("button", {name: label, exact: true}).click();
    await d.waitFor({state: "detached"});
  };
  const restore = async page => { await answer(page, "Recover private draft", "Restore draft"); await page.waitForFunction(() => WaffleNavHost.isDirty()); };
  const stored = page => page.evaluate(async () => (await WaffleFolderDrafts.storage.list()).sort((a, b) => b.written - a.written)
    .map(h => [...h.rows.filter(r => !r.used).map(r => r.kind), ...(h.settings ? ["notes"] : [])].sort()));
  const offered = page => page.evaluate(async () => (await WaffleNavHost.folderProject().listDrafts()).map(o => o.state));
  const save = page => page.evaluate(async () => { await WaffleNavHost.saveProject({all: true}); await WaffleNavHost.folderProject().flushDrafts(); });
  // A folder, and a window that restored the draft a crashed one left: the board and one thing more.
  let n = 0;
  const begin = async what => {
    const dir = path.join(tmp, "Sensor " + ++n);
    fs.cpSync(path.join(repo, "mcp/examples/sensor-interface"), dir, {recursive: true});
    // (A board of over 64 KB: its drafts are the saved file, in parts, and the edits.)
    const file = path.join(dir, "Sensor board.wpcb"), lines = fs.readFileSync(file, "utf8").split("\n"), at = lines.findIndex(l => l.includes('"kind":"track"'));
    lines.splice(at, 0, ...Array.from({length: 600}, (_, i) => JSON.stringify({...JSON.parse(lines[at]), id: "history-0" + String(i).padStart(12, "0")})));
    fs.writeFileSync(file, lines.join("\n"));
    host.pick(path.join(dir, "Board.waffle"));
    const first = await start(), context = first.page.context();
    for (const each of new Set(["pcb", what])) await edit(first.page, each);
    await crash(first.page);
    const s = await start(context);
    await restore(s.page);
    const change = async (name, how) => {
      const file = path.join(dir, name), lines = fs.readFileSync(file, "utf8").split("\n");
      fs.writeFileSync(file, how(lines).join("\n"));
      host.deliver(s, [name]).catch(() => {}); // (Waits for the question's answer.)
    };
    return {dir, context, s, page: s.page, change};
  };
  // What was given up is offered again after a crash, and the save of the later draft leaves it alone.
  const kept = async ({context, page}, what) => {
    await page.evaluate(() => WaffleNavHost.folderProject().flushDrafts({required: true}));
    assert.deepEqual(await mine(page), ["pcb"], what + " was given up here");
    assert.deepEqual(await offered(page), ["changed"], "the earlier draft is offered again: its " + what + " is nowhere else");
    await crash(page);
    const {page: next} = await start(context);
    assert.deepEqual(await offered(next), ["matches", "changed"]);
    await restore(next);
    await answer(next, "Recover private draft", "Keep for later");
    await save(next);
    assert.deepEqual(await mine(next), ["pcb"]);
    assert.deepEqual(await stored(next), [["pcb", what].sort()], "a save that did not write the " + what + " keeps the draft that has it");
    await context.close();
  };
  try {
    const sheet = "Analog front end.wsch", without = kind => lines => lines.filter((line, i) => i !== lines.findIndex(l => l.includes('"kind":"' + kind + '"')));
    let w = await begin("schematic");
    await w.change(sheet, without("wire"));
    await answer(w.page, "Document changed on disk", "Use disk version");
    await w.page.waitForFunction(() => !WaffleNavHost.folderProject().conflicts.size);
    await kept(w, "schematic");

    // Discarding the document's changes takes the disk version too, when that changed.
    w = await begin("schematic");
    await w.change(sheet, without("wire"));
    await answer(w.page, "Document changed on disk", "Cancel");
    await w.page.evaluate(() => WaffleFolderProjectUI.revertOwner(WaffleNavHost.folderProject(), WaffleNavHost.project().documents.find(d => d.kind === "schematic").id, WaffleNavHost));
    await kept(w, "schematic");

    w = await begin("notes");
    await w.change("Board.waffle", lines => [...lines.slice(0, -1), '{"kind":"projectSetting","id":"theirs","key":"notes","value":"theirs"}', ""]);
    await answer(w.page, "Project settings changed on disk", "Use disk version");
    await w.page.waitForFunction(() => WaffleNavHost.project().notes === "theirs");
    await kept(w, "notes");

    // Damaged: the store gives back less than was written.
    w = await begin("schematic");
    await edit(w.page, "notes");
    await crash(w.page);
    const {page} = await start(w.context);
    await page.evaluate(() => new Promise((resolve, reject) => {
      const open = indexedDB.open("waffle-folder-drafts");
      open.onsuccess = async () => {
        const [later] = (await WaffleFolderDrafts.storage.list()).filter(h => h.restored), tx = open.result.transaction("originals", "readwrite"), store = tx.objectStore("originals");
        const rows = store.getAll();
        rows.onsuccess = () => { for (const row of rows.result) if (row.writer === later.writer) store.put({...row, value: {...row.value, bytes: row.value.bytes.slice(1)}}); };
        tx.oncomplete = () => { open.result.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
    }));
    await answer(page, "Recover private draft", "Restore draft");
    await page.locator("#status").filter({hasText: "is damaged"}).waitFor();
    await restore(page);
    assert.deepEqual(await mine(page), ["pcb", "schematic"], "the draft that the damaged one had restored is whole");
    assert.equal((await stored(page)).length, 2, "and the damaged one is kept");
    for (const {errors} of all) assert.deepEqual(errors, []);
    console.log("browser-drafts-given-up: ok");
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});
