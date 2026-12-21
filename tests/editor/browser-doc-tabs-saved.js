"use strict";
// Unsaved changes per document tab (app/shell/navigation/doc-tabs.js) in the real editor: the tabs keep the
// last clean moment as a moment of the undo journal, not a copy of each document. A document counts as
// changed only while it differs from its saved state (an edit put back by hand, or undone, does not count);
// Don't Save puts it back as it was saved, in one undo step, also after an undo past the save, from a redo
// state or from an alternate branch, with every declaration checked against a whole-project comparison
// (verification on); and Undo brings the unsaved changes back.
// Node: node tests/editor/browser-doc-tabs-saved.js
const assert = require("node:assert/strict"), path = require("node:path"), {pathToFileURL} = require("node:url");
const url = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;

module.exports = async function test(browser) {
  const page = await browser.newPage({viewport: {width: 1400, height: 900}, reducedMotion: "reduce"});
  const errors = []; page.on("pageerror", e => errors.push(e.message)); page.setDefaultTimeout(15000);
  try {
    await page.goto(url);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText: "Sensor board"}).waitFor();
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleDocTabs", "WaffleUndoStore"]);
      globalThis.ATRIUM_UNDO_VERIFY = "throw";
      const h = WaffleNavHost, T = WaffleDocTabs, U = WaffleUndoStore, p = h.project();
      const board = p.documents.find(d => d.kind === "pcb"), sheet = p.documents.find(d => d.kind === "schematic");
      const via = board.items.find(i => i.kind === "via");
      globalThis.__t = {h, T, U, board, sheet, via, json: d => JSON.stringify(d)};
    });
    // A clean moment after an edit (as a saved-back import has one; saving the demo makes it a folder
    // project, whose owners say what changed themselves): the clean moment has a step before it.
    const saved = await page.evaluate(async () => {
      const {h, T, board, via, json} = __t;
      h.edit(() => { via.x += 1; }, "Move", [via]);
      const dirty = h.isDirty, clean = T.modified(board.id);
      h.isDirty = () => false; T.capture(); h.isDirty = dirty;
      __t.saved = json(board);
      return {folder: !!h.folderProject?.(), dirty: h.isDirty(), before: clean, board: T.modified(board.id), sheet: T.modified(__t.sheet.id)};
    });
    assert.deepEqual(saved, {folder: false, dirty: true, before: true, board: false, sheet: false}, "at the clean moment no document has changed");
    const counts = await page.evaluate(async () => {
      const {h, T, board, sheet, via} = __t, out = {};
      h.edit(() => { via.x += 2; }, "Move", [via]);
      out.edited = [T.modified(board.id), T.modified(sheet.id)];
      // Put back by hand: equal to the saved state again, though the project stays unsaved.
      h.edit(() => { via.x -= 2; }, "Move back", [via]);
      out.byHand = [h.isDirty(), T.modified(board.id)];
      h.edit(() => { sheet.name += " (edited)"; }, "Rename", [{doc: sheet, fields: ["name"]}]);
      out.renamed = [T.modified(board.id), T.modified(sheet.id)];
      h.act("undo"); out.undone = T.modified(sheet.id);
      // Undo past the save: the board differs from its saved state again (the saved state is a redo state).
      h.act("undo"); h.act("undo"); h.act("undo");
      out.pastSave = T.modified(board.id);
      return out;
    });
    assert.deepEqual(counts, {edited: [true, false], byHand: [true, false], renamed: [false, true], undone: false, pastSave: true});
    // Don't Save from there: the board goes back to its saved state (redo states read), in one undo step.
    const fromRedo = await page.evaluate(async () => {
      const {h, T, board, json} = __t;
      const steps = h.undoSteps().history.length;
      const closed = T.run(h, "close", {id: board.id});
      await new Promise(r => setTimeout(r, 50));
      [...document.querySelectorAll("dialog.doc-tabs-dialog[open] button")].find(b => b.textContent === "Don’t save").click();
      const ok = await closed;
      return {ok, back: json(board) === __t.saved, modified: T.modified(board.id), oneStep: h.undoSteps().history.length === steps + 1, missed: __t.U.stats().missed};
    });
    assert.deepEqual(fromRedo, {ok: true, back: true, modified: false, oneStep: true, missed: 0}, "Don't Save after an undo past the save");
    // Undo brings the unsaved board back; an edit then keeps the saved state on an alternate branch.
    const fromBranch = await page.evaluate(async () => {
      const {h, T, board, via, json} = __t;
      h.act("undo");
      const undone = T.modified(board.id);
      h.act("undo");
      const other = board.items.find(i => i.kind === "via" && i !== via);
      h.edit(() => { other.y += 1; }, "Move other", [other]);
      const branched = T.modified(board.id);
      await WaffleVSKeys?.show?.(board.id);
      const closed = T.run(h, "close", {id: board.id});
      await new Promise(r => setTimeout(r, 50));
      [...document.querySelectorAll("dialog.doc-tabs-dialog[open] button")].find(b => b.textContent === "Don’t save").click();
      const ok = await closed;
      return {undone, branched, ok, back: json(board) === __t.saved, missed: __t.U.stats().missed};
    });
    assert.deepEqual(fromBranch, {undone: true, branched: true, ok: true, back: true, missed: 0}, "Don't Save with the saved state on an alternate branch");
    // Items that came and went since the save: Don't Save takes the new one out and brings the old one back.
    const items = await page.evaluate(async () => {
      const {h, T, board, json} = __t;
      WaffleVSKeys?.show?.(board.id); h.selectDocument(board.id);
      const gone = board.items.find(i => i.kind === "track"), fresh = {id: Waffle.id(), kind: "via", x: 3, y: 3, net: "", layer: "Multi", diameter: .6, drill: .3};
      h.edit(() => { board.items.splice(board.items.indexOf(gone), 1); board.items.unshift(fresh); }, "Swap", [gone, fresh]);
      const closed = T.run(h, "close", {id: board.id});
      await new Promise(r => setTimeout(r, 50));
      [...document.querySelectorAll("dialog.doc-tabs-dialog[open] button")].find(b => b.textContent === "Don’t save").click();
      const ok = await closed;
      const restored = board.items.find(i => i.id === gone.id);
      return {ok, back: json(board) === __t.saved, freshGone: !board.items.includes(fresh), oldBack: !!restored, missed: __t.U.stats().missed};
    });
    assert.deepEqual(items, {ok: true, back: true, freshGone: true, oldBack: true, missed: 0}, "Don't Save after items came and went");
    // One changed document: the question guards unsaved work, so it keeps main's keys: it starts on Cancel and Enter
    // keeps the tab and the change (nothing is saved). The project's save is stubbed: only a request would be recorded.
    await page.evaluate(async () => {
      const {h, T, board} = __t, asked = [], via = board.items.find(i => i.kind === "via");
      await WaffleVSKeys?.show?.(board.id); await h.selectDocument(board.id);
      h.edit(() => { via.x += 1; }, "Move", [via]);
      const save = h.saveProject; h.saveProject = async o => { asked.push(o.only); return true; };
      const closed = T.run(h, "close", {id: board.id});
      await new Promise(r => setTimeout(r, 50));
      const focused = document.activeElement?.closest("dialog.doc-tabs-dialog") ? document.activeElement.textContent : null;
      __t.finish = async () => { const ok = await closed; h.saveProject = save; return {focused, asked, closed: ok, modified: T.modified(board.id)}; };
    });
    await page.keyboard.press("Enter");
    assert.deepEqual(await page.evaluate(() => __t.finish()), {focused: "Cancel", asked: [], closed: false, modified: true}, "Enter on the save question keeps the tab and its change");
    // A journal mark from before the first draft cannot supply its documents.
    const switched = await page.evaluate(async () => {
      const {h, T, board, json} = __t, before = json(board);
      const store = await WaffleLazy.need("WaffleRevisionStore");
      h.edit(() => store.start(h.project()), "Start draft", [{fields:["revision"]}]);
      const closed = T.run(h, "close", {id:board.id});
      [...document.querySelectorAll("dialog.doc-tabs-dialog[open] button")].find(b => b.textContent === "Don’t save").click();
      const result = [await closed, json(board) === before, T.modified(board.id)];
      h.act("undo");
      return result;
    });
    assert.deepEqual(switched, [false,true,true], "Don't Save keeps the edited draft open");
    // A confirmation belongs to the reviewed changes, including when an identical copy is active.
    const stale = await page.evaluate(async () => {
      const {h, T, board} = __t;
      const close = T.run(h, "close", {id:board.id});
      await h.openProject(Waffle.clone(h.project()), {forceNewSlot:true, dirty:false});
      await h.selectDocument(board.id);
      T.capture();
      const other = h.doc();
      h.edit(() => { other.name = "Keep this change"; }, "Rename", [{doc:other, fields:["name"]}]);
      [...document.querySelectorAll("dialog.doc-tabs-dialog[open] button")].find(b => b.textContent === "Don’t save").click();
      return [await close, other.name, T.modified(other.id), h.currentId() === board.id];
    });
    assert.deepEqual(stale, [false, "Keep this change", true, true], "a stale close cannot discard a same-ID copy");
    const adopted = await page.evaluate(async () => {
      const {h, T} = __t, id = h.currentId();
      const closed = T.run(h, "close", {id});
      [...document.querySelectorAll("dialog.doc-tabs-dialog[open] button")].find(b => b.textContent === "Save").click();
      return [await closed, !!h.folderProject(), h.isDirty(), !h.folderProject().localState.openTabs.includes(id)];
    });
    assert.deepEqual(adopted, [true,true,false,true], "a successful first save can close its own adopted tab");

    const batch = await page.evaluate(async () => {
      const {h,T} = __t, folder = h.folderProject(), discard = folder.discardDocument;
      for (const d of folder.documents()) await h.selectDocument(d.id);
      const docs = h.project().documents, saved = Waffle.clone(docs), seen = [];
      const rename = (d,name) => h.edit(() => { d.name = name; }, "Rename", [{doc:d, fields:["name"]}]);
      for (const d of docs) rename(d, d.name + " (edited)");
      let other;
      folder.discardDocument = async (id, apply) => {
        seen.push(id);
        await Promise.resolve();
        if (!other) { other = docs.find(d => d.id !== id); rename(other, "Unreviewed edit"); }
        return apply(saved.find(d => d.id === id));
      };
      try {
        const closed = T.run(h, "all");
        await new Promise(requestAnimationFrame);
        [...document.querySelectorAll("dialog.doc-tabs-dialog[open] button")].find(b => b.textContent === "Don’t save").click();
        return [await closed, seen.length, other.name, T.modified(other.id)];
      } finally { folder.discardDocument = discard; }
    });
    assert.deepEqual(batch, [false,1,"Unreviewed edit",true], "a changed batch stops before reverting the next document");
    // No saved owner exists for a newly added sheet. Closing its tab keeps the unsaved sheet.
    await page.evaluate(() => WaffleNavHost.act("add-schematic"));
    const add = page.getByRole("dialog", {name:"Add schematic sheet", exact:true});
    await add.locator("input").fill("Unsaved sheet");
    await add.getByRole("button", {name:"Add", exact:true}).click();
    await page.waitForFunction(() => WaffleNavHost.doc().name === "Unsaved sheet" &&
      WaffleDocTabs.modified(WaffleNavHost.currentId()) &&
      [...document.querySelectorAll("#document-tabs [data-tab]")].some(t => !t.hidden && t.dataset.tab === WaffleNavHost.currentId()));
    const fresh = await page.evaluate(async () => {
      const {h,T} = __t, id = h.currentId();
      const closed = T.run(h, "close", {id});
      [...document.querySelectorAll("dialog.doc-tabs-dialog[open] button")].find(b => b.textContent === "Don’t save").click();
      return [await closed, h.docById(id)?.name, T.modified(id), h.folderProject().localState.openTabs.includes(id)];
    });
    assert.deepEqual(fresh, [true,"Unsaved sheet",true,false], "Don’t Save closes only a new sheet’s tab");
    // Opening a new draft can reuse the same project and document objects.
    const delayed = await page.evaluate(async () => {
      const h = WaffleNavHost, p = Waffle.project("Tab owner");
      await WaffleLazy.need(["WaffleContextMenu", "WaffleRevisions"]);
      WaffleRevisions.start(p);
      await h.openProject(p, {forceNewSlot:true, dirty:false});
      await new Promise(requestAnimationFrame);
      WaffleDocTabs.capture();
      const board = h.currentId();
      const tab = () => [...document.querySelectorAll("#document-tabs [data-tab]")].find(t => t.dataset.tab === board);
      const close = async switchDraft => {
        const menu = WaffleContextMenu.explorer(h, tab(), 100, 100);
        menu.querySelector('[data-menu-action="close-document"]').click();
        // The action awaits WaffleDocTabs even when its script is cached.
        if (switchDraft) h.edit(() => WaffleRevisions.newFrom(p, null));
        await new Promise(requestAnimationFrame);
        return h.currentId() === board && tab()?.hidden === false;
      };
      return [await close(true), p.revision.letter, await close(false)];
    });
    assert.deepEqual(delayed, [true, "B", false], "Close from the previous draft is ignored and a fresh Close works");
    assert.deepEqual(errors, []);
    console.log("PASS doc tabs: changed documents from the journal; Don't Save from the log, a redo state and a branch");
  } finally { await page.close(); }
};

if (require.main === module) (async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ?
    {executablePath: process.env.CHROME} : {channel: "chrome"});
  try { await module.exports(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
