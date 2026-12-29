"use strict";
// Switching drafts, second review of issue 586. Real app in Chromium, with the folder grants on disk
// (tests/support/browser-folder-host.cjs), on a saved folder project:
//  - a draft with a sheet the other draft lacks, that sheet the current tab, in a split view and under an open
//    dialog: opening the other draft, Undo and Redo leave every view on documents that exist, with no page error;
//  - the release flow's checks belong to one draft and one design: Release… on another draft starts it again, and
//    an edit after the checks clears them, so a release never records another draft's checks or stale ones;
//  - an edit landing while New draft plans the parked files is in the parked draft;
//  - a refused label is the dialog's message, never a failure; Enter in Label commits it and the chip follows;
//  - after Open and Delete the focus is on the table; long notes end in an ellipsis inside the dialog;
//  - another window opening another draft: this window follows it, keeps its unsaved edits (and notes) as a new parked
//    draft and says so; its open Board revisions dialog and status chip repaint, a dialog about the draft it left
//    closes and says so; nothing is mixed, Undo stops there, and its save keeps the kept draft, whose label stays in the series; a change saved there clears this window's checks;
//  - the label series goes on past a deleted draft, and a draft from a deleted draft says so;
//  - a reviewed merge may release; a script's edit to the released design, or its release proposal (whole, partial, or
//    with the next draft), is refused alike by the editor and the headless API, with the notice, and nothing is recorded.
// SCREENS=<folder> saves the dialog in each state there, in the light and dark themes and on a touch screen.
// Run: node tests/project/browser-drafts-switch.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {chromium} = require("../support/playwright.cjs");
const {createStaticServer} = require("../support/browser-app-server.cjs");
const {folderHost} = require("../support/browser-folder-host.cjs");

const repo = path.resolve(__dirname, "../..");

require("../support/async-suite.cjs")(async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "waffle-drafts-switch-")));
  const server = createStaticServer({root: path.join(repo, "app"), decode: true, requireFile: true});
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  const host = folderHost(browser, {url: "http://127.0.0.1:" + server.address().port + "/index.html"});
  const sessions = [];
  const project = name => {
    const dir = path.join(tmp, name), manifest = path.join(dir, "Sensor.waffle");
    fs.cpSync(path.join(repo, "mcp/examples/sensor-interface"), dir, {recursive: true});
    fs.renameSync(path.join(dir, "Board.waffle"), manifest);
    return {dir, manifest};
  };
  const open = async (manifest, options, loadHistory = true) => {
    host.pick(manifest);
    const s = await host.session(options);
    sessions.push(s);
    // Every edit, and every change another window makes here, names what it writes.
    await s.page.evaluate(() => { globalThis.ATRIUM_UNDO_VERIFY = "throw"; WafflePower.setMode("always"); WaffleNavHost.act("open"); });
    await s.page.waitForFunction(() => { const f = WaffleNavHost.folderProject?.(); return f && f.hasPresented(f.activeId); }, null, {timeout: 30000});
    await s.page.evaluate(() => WaffleNavHost.requireProjectClosure({purpose: "release"}));
    // The headless API is for hosts without a page, which load its keeper themselves (mcp/headless.js), as this one does.
    await s.page.addScriptTag({url: "kernel/transactions/headless-keeper.js"});
    if (loadHistory) await s.page.evaluate(() => WaffleLazy.need("WaffleRevisionsUI"));
    return s;
  };
  const act = (page, action) => page.evaluate(async action => {
    const deps = WaffleLazy.forAction(action, WaffleNavHost.doc()?.kind);
    if (deps) await WaffleLazy.need(deps);
    WaffleNavHost.act(action);
  }, action);
  const saveAll = async page => {
    await act(page, "save-all");
    await page.waitForFunction(() => { const f = WaffleNavHost.folderProject(); return !f.dirty && !f.pendingSave; }, null, {timeout: 60000})
      .catch(async e => { throw Error("Save all: " + await page.evaluate(() => document.getElementById("status")?.textContent) + " / " + e.message); });
  };
  const revisions = page => page.locator("dialog.revisions-dialog[open]");
  const close = async page => { await page.keyboard.press("Escape"); await revisions(page).waitFor({state: "detached"}); };
  const rowAction = async (page, label) => {
    await revisions(page).locator("tbody tr").filter({has: page.locator(`[aria-label="${label}"]`)}).hover();
    await revisions(page).getByRole("button", {name: label, exact: true}).click();
  };
  const status = page => page.evaluate(() => document.getElementById("status")?.textContent || "");
  const open_ = page => page.evaluate(() => WaffleRevisions.working(WaffleNavHost.project()).letter);
  const partX = page => page.evaluate(() => WaffleNavHost.project().documents.find(d => d.kind === "pcb").items.find(i => i.kind === "part").x);
  const move = (page, x) => page.evaluate(x => {
    const h = WaffleNavHost, board = h.project().documents.find(d => d.kind === "pcb"), part = board.items.find(i => i.kind === "part");
    h.edit(() => { part.x = x; }, "Move", [{doc: board, items: [part]}]);
  }, x);
  const screens = process.env.SCREENS;
  const shot = async (page, name) => {
    if (!screens) return;
    await page.waitForTimeout(250);
    await page.screenshot({path: path.join(screens, name + ".png")});
  };
  // Every view's document exists: the current one, the tabs, the split view's other pane.
  const views = page => page.evaluate(() => {
    const h = WaffleNavHost, ids = new Set(h.project().documents.map(d => d.id)), f = h.folderProject();
    return {current: ids.has(h.currentId()), active: !f.activeId || ids.has(f.activeId) || f.documentWindow(Infinity, null).some(d => d.id === f.activeId),
      tabs: f.documents().every(d => ids.has(d.id) || !!f.getDocumentRef(d.id))};
  });
  const failures = page => page.evaluate(() => globalThis.__failed || 0);
  const spyFailures = page => page.evaluate(() => {
    const D = globalThis.WaffleDiagnostics;
    if (!D || D.__spied) return;
    const failed = D.failed.bind(D);
    D.failed = (...a) => { globalThis.__failed = (globalThis.__failed || 0) + 1; return failed(...a); };
    D.__spied = true;
  });

  try {
    // A second window receives a release before it has needed the optional history package.
    {
      const {manifest} = project("cold");
      const one = await open(manifest), {page, errors} = await open(manifest, undefined, false);
      const x = await partX(page);
      const applied = await one.page.evaluate(async () => {
        const ai = await WaffleLazy.need("WaffleAI"), h = WaffleNavHost, p = h.project(), released = Waffle.clone(p);
        WaffleRevisions.freeze(released, {files:await h.designFiles(), checks:[{id:"drc", status:"pass"}]});
        const {proposal} = WaffleProposal.build(p, released);
        return ai.apply({project:p, currentProject:h.project, edit:h.edit}, proposal);
      });
      assert.ok(applied > 0, "a complete reviewed release crosses the lock");
      await saveAll(one.page);
      await page.evaluate(() => WaffleNavHost.folderProject().synchronize([], true));
      const state = () => page.evaluate(() => {
        const h = WaffleNavHost;
        return [!!globalThis.WaffleRevisions, h.project().revision.status, h.isDirty(), !!h.folderProject().pendingSave, h.undoSteps().history.length];
      });
      const clean = [false, "released", false, false, 0];
      assert.deepEqual(await state(), clean);
      assert.equal(await page.evaluate(() => WaffleNavHost.amend(() => { throw Error("locked"); })), false);
      await move(page, x + 10);
      assert.equal(await partX(page), x);
      assert.deepEqual(await state(), clean);
      await page.evaluate(() => WaffleNavHost.saveAll());
      assert.equal(await partX((await open(manifest)).page), x);
      assert.deepEqual(errors, []);
    }
    // A confirmed Git merge can cross the checkpoint lock created by its own release.
    {
      const {manifest} = project("merge-release");
      const {page, errors} = await open(manifest, undefined, false);
      await page.evaluate(async () => {
        const h = WaffleNavHost, p = h.project(), folder = h.folderProject();
        const merge = await WaffleLazy.need("WaffleMergeUI"), store = await WaffleLazy.need("WaffleRevisionStore");
        const base = Waffle.clone(p), theirs = Waffle.clone(p);
        store.freeze(theirs, {files: await folder.designFiles()});
        await merge.open(h, {base, ours:base, theirs, folder, active:() => h.project() === p, verifyStages() {}});
      });
      const dialog = page.getByRole("dialog", {name:/^Merge result/});
      await dialog.getByRole("button", {name:"Apply to editor", exact:true}).click();
      await page.getByRole("button", {name:"Apply merge", exact:true}).click({timeout:5000});
      await dialog.waitFor({state:"detached", timeout:5000}).catch(async e => { throw Error(await status(page) + " / " + e.message); });
      assert.equal(await page.evaluate(() => WaffleRevisionRecord.locked(WaffleNavHost.project())), true);
      // A script's edit to the released design: the editor and the headless API refuse it alike.
      const edits = await page.evaluate(async () => {
        await WaffleLazy.need("WaffleExtensions");
        const rename = 'const d = await api.documents.active(); return api.transaction(tx => tx.setDocument(d.id, {name:"Late"}));';
        const editor = await WaffleExtensions.runScript(rename);
        const headless = WaffleAPI.headless(Waffle.clone(WaffleNavHost.project()), {extension: {id: "script", permissions: WaffleAPI.SCRIPT_PERMISSIONS}});
        const d = headless.api.documents.active();
        const answer = ({applied, blocked}) => ({applied, blocked});
        return {editor: answer(editor.value), headless: answer(headless.api.transaction(tx => tx.setDocument(d.id, {name: "Late"})))};
      });
      assert.deepEqual(edits, {editor: {applied: 0, blocked: true}, headless: {applied: 0, blocked: true}});
      await saveAll(page);
      assert.deepEqual(errors, []);
    }
    // The same release submitted as a proposal by a script, not reviewed, alone or with the next draft opened after it:
    // the editor and the headless API refuse it as they refuse an edit to a released design, {applied:0, blocked:true}
    // with the read-only notice (tests/project/variants-revisions.cjs holds MCP to it), and nothing is released, recorded
    // or left unsaved. The revision store keeps exactly the keys it had, without the refused release's chunks (which a
    // private draft would otherwise keep): with no store yet, and with Rev A released and draft B open, where the
    // proposal adds its chunks to the store there is. A partial release is refused by the revision checks behind the lock.
    let cold;
    for (const present of [false, true]) {
      const {manifest} = project("proposal-release-" + present), {page, errors} = await open(manifest, undefined, false);
      const result = await page.evaluate(async present => {
        const h = WaffleNavHost, folder = h.folderProject(), status = document.getElementById("status");
        const store = await WaffleLazy.need("WaffleRevisionStore");
        await WaffleLazy.need("WaffleExtensions");
        if (present) {
          const files = await folder.designFiles();
          WaffleRevisionRecord.allow(() => h.edit(() => { store.freeze(h.project(), {files}); store.newFrom(h.project(), null); }, "Release"), h.project());
        }
        // All drafted once, against the project as it is before any is refused.
        const p0 = h.project(), released = Waffle.clone(p0), steps = h.undoSteps().history.length, dirty = folder.dirty || h.isDirty();
        store.freeze(released, {files: await folder.designFiles(), checks: [{id: "drc", status: "pass"}]});
        const andNext = Waffle.clone(released);
        store.newFrom(andNext, null);
        const build = q => WaffleProposal.build(p0, q, {allowV1: false, tool: "test", summary: "Release"}).proposal;
        const release = build(released);
        const proposals = {release, releaseAndNext: build(andNext), partial: {...release, ops: release.ops.filter(o => o.path?.[0] === "revision")}};
        const storeOf = p => ({held: Object.hasOwn(p, "revisionStore"), object: p.revisionStore, keys: Object.keys(p.revisionStore || {}).sort().join()});
        const storeBefore = storeOf(p0), count = (p0.revisions || []).length;
        const answers = {};
        for (const [name, proposal] of Object.entries(proposals)) {
          const notices = [];
          const headless = WaffleAPI.headless(Waffle.clone(h.project()), {extension: {id: "script", permissions: WaffleAPI.SCRIPT_PERMISSIONS}, info: m => notices.push(m)});
          let answer;
          try { answer = await headless.api.proposals.submit(proposal, "Release"); } catch (e) { answer = e.message; }
          status.textContent = "";
          const editor = await WaffleExtensions.runScript('return api.proposals.submit(args, "Release");', {args: proposal});
          answers[name] = {editor: editor.error?.message ?? editor.value, shown: status.textContent, headless: answer, notices,
            released: WaffleRevisionRecord.locked(headless.project) || (headless.project.revisions || []).length !== count};
        }
        const p = h.project(), storeAfter = storeOf(p);
        return {answers, release, working: WaffleRevisionRecord.working(p)?.letter ?? null, released: WaffleRevisionRecord.locked(p) || (p.revisions || []).length !== count,
          storeKeys: storeBefore.keys.split(",").filter(Boolean).length,
          sameStore: p === p0 && storeAfter.held === storeBefore.held && storeAfter.object === storeBefore.object && storeAfter.keys === storeBefore.keys,
          steps: h.undoSteps().history.length - steps, dirtyChanged: (folder.dirty || h.isDirty()) !== dirty};
      }, present);
      const letter = present ? "B" : "A", READ_ONLY = "Rev " + letter + " is released and read-only. Start a new revision to edit it.";
      const PARTIAL = "Rev " + letter + " needs its frozen copy. Apply the complete release or use Release revision.";
      const refused = {editor: {applied: 0, blocked: true}, shown: READ_ONLY, headless: {applied: 0, blocked: true}, notices: [READ_ONLY], released: false};
      assert.equal(result.storeKeys > 0, present, "the store is there only after Rev A");
      delete result.storeKeys;
      if (!present) cold = {manifest, release: result.release, notice: READ_ONLY};
      delete result.release;
      assert.deepEqual(result, {answers: {release: refused, releaseAndNext: refused,
        partial: {editor: PARTIAL, shown: "", headless: PARTIAL, notices: [], released: false}}, working: present ? "B" : null, released: false, sameStore: true, steps: 0, dirtyChanged: false},
        present ? "store present" : "no store");
      assert.deepEqual(errors, []);
    }
    // The same release where nothing has loaded the revision store: every host loads it for the proposal and answers alike.
    // An edit to the design leaves it unloaded.
    for (const [name, refused] of [["editor", {applied: 0, blocked: true}], ["headless", {applied: 0, blocked: true}], ["command", {applied: 0}]]) {
      const {page, errors} = await open(cold.manifest, undefined, false);
      const result = await page.evaluate(async ({name, release}) => {
        const h = WaffleNavHost, status = document.getElementById("status"), stores = [], store = () => stores.push(typeof globalThis.WaffleRevisionStore);
        await WaffleLazy.need("WaffleExtensions");
        const renamed = await WaffleExtensions.runScript('const d = await api.documents.active(); return api.transaction(tx => tx.setDocument(d.id, {name: "Renamed"}));');
        await h.act("undo");
        store();
        const notices = [], count = (h.project().revisions || []).length;
        status.textContent = "";
        let answer;
        if (name === "editor") {
          const run = await WaffleExtensions.runScript('return api.proposals.submit(args, "Release");', {args: release});
          answer = run.error?.message ?? run.value;
        } else if (name === "headless") answer = await WaffleAPI.headless(Waffle.clone(h.project()), {extension: {id: "script", permissions: WaffleAPI.SCRIPT_PERMISSIONS}, info: m => notices.push(m)}).api.proposals.submit(release, "Release");
        else {
          (await WaffleLazy.need("WafflePrefs")).set("butter.visualHistory", true);
          answer = (await WaffleButterEditor.apply("butter.visualHistory.record-edit", {ops: release.ops, label: "Release"})).result;
        }
        store();
        return {renamed: renamed.value.applied, stores, answer, notice: notices[0] ?? status.textContent,
          released: WaffleRevisionRecord.locked(h.project()) || (h.project().revisions || []).length !== count};
      }, {name, release: cold.release});
      assert.deepEqual(result, {renamed: 1, stores: ["undefined", "object"], answer: refused, notice: cold.notice, released: false}, name);
      assert.deepEqual(errors, []);
    }

    // The saved document ID still exists after switching drafts, but the
    // version on disk belongs to B. Closing A must never import B's edits.
    {
      const {manifest} = project("discard"), {page, errors} = await open(manifest);
      const original = await page.evaluate(async () => {
        await WaffleLazy.need("WaffleDocTabs");
        const h = WaffleNavHost;
        await WaffleRevisionsUI.newFrom({}, null);
        await WaffleRevisionsUI.newFrom({}, null);
        const doc = h.doc(), name = doc.name;
        h.edit(() => { doc.name = "Only B"; }, "Rename", [{doc, fields:["name"]}]);
        return {id:doc.id, name};
      });
      await saveAll(page);
      await page.evaluate(() => WaffleRevisionsUI.switchDraft({}, "A"));
      assert.equal(await open_(page), "A");
      const closing = page.evaluate(id => WaffleDocTabs.run(WaffleNavHost, "close", {id}), original.id);
      await page.getByRole("button", {name:"Don’t save", exact:true}).click();
      assert.equal(await closing, false);
      await saveAll(page);
      for (const [letter, name] of [["B", "Only B"], ["A", original.name]]) {
        await page.evaluate(key => WaffleRevisionsUI.switchDraft({}, key), letter);
        assert.equal(await open_(page), letter);
        assert.equal(await page.evaluate(id => WaffleNavHost.docById(id).name, original.id), name);
      }
      assert.deepEqual(errors, []);
    }

    // ------------------------------------------------- one window: switching, release state, labels, focus, notes
    {
      const {manifest} = project("one");
      const {page, errors} = await open(manifest);
      await spyFailures(page);
      await act(page, "revisions");
      await revisions(page).getByRole("button", {name: "Start Rev A", exact: true}).click();
      await page.waitForFunction(() => WaffleNavHost.project().revision?.status === "draft");
      await close(page);
      await saveAll(page);
      await page.evaluate(() => WaffleRevisionsUI.newFrom({}, null));
      assert.equal(await open_(page), "B");

      // A sheet only Rev B has, the current tab, shown in the split view's other pane too, and under a rename dialog.
      const extra = await page.evaluate(() => {
        const h = WaffleNavHost, sheet = Waffle.sheet("schematic", "Bench notes");
        h.edit(() => { h.project().documents.push(sheet); }, "Add schematic sheet", [{doc: sheet, items: [], fields: true}]);
        h.selectDocument(sheet.id);
        return sheet.id;
      });
      const board = await page.evaluate(() => WaffleNavHost.project().documents.find(d => d.kind === "pcb").id);
      await page.evaluate(id => WaffleNavHost.openSplit("right", id), board);
      await page.evaluate(id => WaffleNavHost.selectDocument(id), extra);
      assert.equal(await page.evaluate(() => WaffleNavHost.currentId()), extra);
      await act(page, "rename-document");
      const rename = page.getByRole("dialog", {name: "Rename document", exact: true});
      await rename.waitFor();
      // Rev A opens (from the menu's command, with the rename dialog still open).
      await page.evaluate(() => WaffleRevisionsUI.switchDraft({}, "A"));
      assert.equal(await open_(page), "A");
      assert.deepEqual(await views(page), {current: true, active: true, tabs: true}, "after Open, every view shows a document of Rev A");
      await rename.waitFor({state: "detached"});
      const sheet = await page.evaluate(() => WaffleNavHost.project().documents.find(d => d.kind === "schematic").id);
      await page.evaluate(id => WaffleNavHost.selectDocument(id), sheet);
      await page.evaluate(id => WaffleNavHost.selectDocument(id), board);
      await act(page, "undo");
      await page.waitForFunction(() => WaffleRevisions.working(WaffleNavHost.project()).letter === "B");
      await page.evaluate(id => WaffleNavHost.selectDocument(id), extra);
      await act(page, "redo");
      await page.waitForFunction(() => WaffleRevisions.working(WaffleNavHost.project()).letter === "A");
      assert.deepEqual(await views(page), {current: true, active: true, tabs: true}, "after Undo and Redo too");
      assert.deepEqual(errors, [], "no page error");
      await page.evaluate(() => WaffleNavHost.closeSplit?.());

      // The release flow's checks belong to the draft they ran on.
      await act(page, "revisions");
      await revisions(page).getByRole("button", {name: "Release Rev A…", exact: true}).click();
      await revisions(page).getByRole("button", {name: "Run checks", exact: true}).click();
      await revisions(page).getByRole("button", {name: "Run checks again"}).waitFor({timeout: 180000});
      for (const why of await revisions(page).getByRole("textbox", {name: /^Reason to release despite/}).all()) await why.fill("Typed for Rev A");
      await revisions(page).getByRole("button", {name: "Back", exact: true}).click();
      await rowAction(page, "Open Rev B and release it");
      await page.waitForFunction(() => WaffleRevisions.working(WaffleNavHost.project()).letter === "B");
      await revisions(page).getByText("Not run yet.").waitFor();
      assert.equal(await revisions(page).getByRole("button", {name: "Release Rev B", exact: true}).isDisabled(), true, "Rev B's release waits for its own checks");
      await shot(page, "light-1-release-another-draft");
      await revisions(page).getByRole("button", {name: "Run checks", exact: true}).click();
      await revisions(page).getByRole("button", {name: "Run checks again"}).waitFor({timeout: 180000});
      for (const why of await revisions(page).getByRole("textbox", {name: /^Reason to release despite/}).all())
        assert.equal(await why.inputValue(), "", "Rev A's reasons stay with Rev A");
      // An edit after the checks: they no longer describe the design.
      await move(page, (await partX(page)) + 2.54);
      for (const why of await revisions(page).getByRole("textbox", {name: /^Reason to release despite/}).all()) await why.fill("Bench board");
      await revisions(page).locator("#rev-outputs").uncheck();
      await revisions(page).getByRole("button", {name: "Release Rev B", exact: true}).click();
      await page.waitForFunction(() => /changed after the checks ran/.test(document.querySelector("dialog.revisions-dialog[open] .ui-dialog-status, dialog.revisions-dialog[open] [role=status]")?.textContent || ""), null, {timeout: 10000});
      assert.equal(await page.evaluate(() => WaffleRevisions.working(WaffleNavHost.project()).status), "draft", "nothing was released");
      await shot(page, "light-2-checks-stale");
      await revisions(page).getByRole("button", {name: "Back", exact: true}).click();

      // A refused label is the dialog's message; Enter commits the label and the chip follows.
      const label = revisions(page).getByRole("textbox", {name: "Label", exact: true});
      await label.fill("no good!");
      await label.press("Enter");
      await revisions(page).waitFor();
      assert.equal(await failures(page), 0, "a refused label is not a failure");
      assert.ok(await label.evaluate(field => field === document.activeElement), "a second Enter stays in Label and presses nothing");
      assert.doesNotMatch(await status(page), /Internal error/);
      await label.fill("D");
      await label.press("Enter");
      await page.waitForFunction(() => WaffleRevisions.working(WaffleNavHost.project()).letter === "D");
      assert.ok(await revisions(page).isVisible(), "Enter in Label leaves the dialog open");
      assert.match(await page.evaluate(() => document.querySelector(".revision-chip")?.textContent || ""), /Rev D/, "the status chip follows");
      await shot(page, "light-3-label-enter");

      // Long notes end in an ellipsis inside the dialog; Open and Delete leave the focus on the table.
      const notes = revisions(page).getByRole("textbox", {name: "Revision notes", exact: true});
      await notes.fill("Bench rework: " + "moved the regulator away from the sensor input and rerouted the analogue ground. ".repeat(6));
      await notes.blur();
      await revisions(page).getByRole("button", {name: "New draft", exact: true}).click();
      await page.waitForFunction(() => WaffleRevisions.working(WaffleNavHost.project()).letter === "E")
        .catch(async e => { throw Error("New draft: " + await status(page) + " / open " + await open_(page) + " / " + e.message); });
      const fits = await page.evaluate(() => {
        const d = document.querySelector("dialog.revisions-dialog[open]"), t = d.querySelector("tbody").closest("table"), cell = t.querySelector("td.revisions-notes");
        return {table: Math.round(t.getBoundingClientRect().right), dialog: Math.round(d.getBoundingClientRect().right), cut: cell.scrollWidth > cell.clientWidth,
          style: getComputedStyle(cell).maxInlineSize + " " + getComputedStyle(cell).textOverflow, layout: getComputedStyle(t).tableLayout};
      });
      assert.ok(fits.table <= fits.dialog && fits.cut, "the table fits the dialog and the note is cut: " + JSON.stringify(fits));
      await shot(page, "light-4-long-notes");
      await rowAction(page, "Open Rev D: Rev E is parked with its edits");
      await page.waitForFunction(() => WaffleRevisions.working(WaffleNavHost.project()).letter === "D");
      await page.waitForFunction(() => !!document.activeElement?.closest("dialog.revisions-dialog tbody tr"));
      await rowAction(page, "Delete the draft Rev E");
      await page.getByRole("dialog", {name: "Delete the draft Rev E?", exact: true}).getByRole("button", {name: "Delete", exact: true}).click();
      await page.waitForFunction(() => !WaffleRevisions.find(WaffleNavHost.project(), "E"));
      await page.waitForFunction(() => !!document.activeElement?.closest("dialog.revisions-dialog tbody tr"));
      assert.match(await status(page), /Undo brings it back/);
      // The label series goes on past the deleted Rev E.
      assert.equal(await page.evaluate(() => WaffleRevisions.nextLetter(WaffleNavHost.project())), "F");
      await close(page);

      // An edit landing while New draft plans the parked files is in the parked draft.
      const x = (await partX(page)) + 5.08;
      await page.evaluate(x => {
        const h = WaffleNavHost, plan = h.designFiles;
        let once = true;
        h.designFiles = async (...a) => {
          const files = await plan(...a);
          if (once) {
            once = false;
            const board = h.project().documents.find(d => d.kind === "pcb"), part = board.items.find(i => i.kind === "part");
            h.edit(() => { part.x = x; }, "Move", [{doc: board, items: [part]}]);
          }
          return files;
        };
      }, x);
      await page.evaluate(() => WaffleRevisionsUI.newFrom({}, null));
      const parked = await page.evaluate(async () => {
        const p = WaffleNavHost.project(), q = WaffleRevisions.find(p, "D");
        return WaffleRevisions.designOf(p, q.id).documents.find(d => d.kind === "pcb").items.find(i => i.kind === "part").x;
      });
      assert.ok(Math.abs(parked - x) < 1e-6, "the edit made during the wait is in the parked draft");
      assert.deepEqual(errors, [], "no page error");
    }

    // ------------------------------------------------- two windows on one folder: an outside switch
    {
      const {dir, manifest} = project("two");
      const one = await open(manifest);
      await act(one.page, "revisions");
      await revisions(one.page).getByRole("button", {name: "Start Rev A", exact: true}).click();
      await one.page.waitForFunction(() => WaffleNavHost.project().revision?.status === "draft");
      await close(one.page);
      await one.page.evaluate(() => WaffleRevisionsUI.newFrom({}, null));
      await saveAll(one.page);
      await one.page.evaluate(() => WaffleRevisionsUI.switchDraft({}, "A"));
      await saveAll(one.page); // A open, B parked, saved
      const two = await open(manifest);
      // Window 2 edits Rev A's schematic and does not save.
      // (A schematic part moved to a place no draft has it: "the note" this window must not lose or mix.)
      const NOTE = 123.19;
      const note = await two.page.evaluate(x => {
        const h = WaffleNavHost, sheet = h.project().documents.find(d => d.kind === "schematic"), part = sheet.items.find(i => i.kind === "part");
        h.edit(() => { part.x = x; }, "Move", [{doc: sheet, items: [part]}]);
        return part.id;
      }, NOTE);
      // ... and types notes on it; its Board revisions dialog stays open while the other window works.
      await two.page.evaluate(() => { const h = WaffleNavHost; h.edit(() => WaffleRevisions.setNotes(h.project(), "Window two's notes"), "Notes", [{fields: ["revision"]}]); });
      const undoBefore = await two.page.evaluate(() => WaffleNavHost.undoSteps().history.length);
      assert.ok(undoBefore > 0);
      await act(two.page, "revisions");
      await revisions(two.page).waitFor();
      // A dialog about Rev A, with text typed in it, is open too: it closes with Rev A and changes nothing in Rev B.
      await act(two.page, "rename-document");
      const rename = two.page.getByRole("dialog", {name: "Rename document"});
      await rename.getByRole("textbox").fill("Typed on Rev A");
      // Window 1 opens Rev B and saves.
      const before = fs.readdirSync(dir, {recursive: true}).map(String);
      await one.page.evaluate(() => WaffleRevisionsUI.switchDraft({}, "B"));
      await saveAll(one.page);
      const changed = fs.readdirSync(dir, {recursive: true}).map(String).filter(f => !f.startsWith(".")).concat(before).filter(f => /\.(waffle|wsch|wpcb)$/.test(f));
      await host.deliver(two, [...new Set(changed)]);
      await two.page.waitForFunction(() => WaffleRevisions.working(WaffleNavHost.project()).letter === "B", null, {timeout: 30000})
        .catch(async e => { throw Error("window 2: " + await status(two.page) + " / " + two.errors.join(" | ") + " / " + e.message); });
      const after = await two.page.evaluate(note => {
        const h = WaffleNavHost, p = h.project(), R = WaffleRevisions;
        const moved = design => design.documents.some(d => d.items.some(i => i.id === note && Math.abs(i.x - 123.19) < 1e-6));
        return {list: R.list(p).map(r => r.letter + " " + r.status), names: p.documents.map(d => d.name), noteHere: moved(p),
          kept: R.list(p).filter(r => r.status === "draft" && r.letter !== "A").map(r => ({letter: r.letter, from: R.fromLabel(p, r), note: moved(R.designOf(p, r.id)), notes: r.notes})),
          dialog: document.querySelector("dialog.revisions-dialog[open]")?.textContent || "",
          undo: h.undoSteps().history.length, status: document.getElementById("status")?.textContent || ""};
      }, note);
      assert.equal(after.noteHere, false, "window 2 shows Rev B's documents, not its own edit: " + JSON.stringify(after));
      assert.deepEqual(after.kept, [{letter: "C", from: "Rev A", note: true, notes: "Window two's notes"}], "its edits to Rev A, notes too, are kept as the draft Rev C");
      assert.match(after.dialog, /Working: Rev B/, "the open Board revisions dialog repaints");
      assert.match(after.status, /Another window opened Rev B and saved\. This window now shows Rev B\. Your unsaved edits to Rev A are kept as a new draft, Rev C\. “Rename document” closed because another project or draft was opened\./);
      assert.ok(!after.names.includes("Typed on Rev A"), "the text typed on Rev A is not in Rev B");
      assert.equal(after.undo, 0, "Undo stops at the outside switch");
      assert.match(await two.page.evaluate(() => document.querySelector(".revision-chip")?.textContent || ""), /Rev B/, "the status chip follows");
      assert.equal(await two.page.evaluate(() => document.querySelectorAll("dialog[open]:not(.revisions-dialog)").length), 0, "no conflict to choose from");
      await shot(two.page, "light-5-outside-switch");
      await close(two.page);
      // The kept draft's label is part of the series: once it is deleted, the next draft is D, not C again.
      assert.equal(await two.page.evaluate(() => { const p = WaffleNavHost.project(), R = WaffleRevisions, c = R.find(p, "C");
        const copy = {...p, revisions: R.list(p).filter(r => r !== c)}; return R.nextLetter(copy); }), "D");
      await saveAll(two.page);
      // Window 1 sees the kept draft once window 2's save reaches it.
      await host.deliver(one, ["Sensor.waffle"]);
      await one.page.waitForFunction(() => !!WaffleRevisions.find(WaffleNavHost.project(), "C"), null, {timeout: 30000});
      // A change saved from another window clears this window's release checks: Release then asks for them again.
      await act(two.page, "revisions");
      await revisions(two.page).getByRole("button", {name: "Release Rev B…", exact: true}).click();
      await revisions(two.page).getByRole("button", {name: "Run checks", exact: true}).click();
      await revisions(two.page).getByRole("button", {name: "Run checks again"}).waitFor({timeout: 180000});
      for (const why of await revisions(two.page).getByRole("textbox", {name: /^Reason to release despite/}).all()) await why.fill("Bench board");
      await revisions(two.page).locator("#rev-outputs").uncheck();
      await move(one.page, (await partX(one.page)) + 2.54);
      await saveAll(one.page);
      await host.deliver(two, ["Sensor.waffle", ...fs.readdirSync(dir).filter(f => /\.wpcb$/.test(f))]);
      await revisions(two.page).getByRole("button", {name: "Release Rev B", exact: true}).click().catch(() => {});
      await two.page.waitForFunction(() => /changed after the checks ran|Not run yet/.test(document.querySelector("dialog.revisions-dialog[open]")?.textContent || ""), null, {timeout: 10000});
      assert.equal(await two.page.evaluate(() => WaffleRevisions.working(WaffleNavHost.project()).status), "draft", "the earlier design's checks are not recorded");
      await two.page.keyboard.press("Escape"); // (from the release view to the overview)
      await close(two.page);
      assert.deepEqual([one.errors, two.errors], [[], []], "no page error");
    }

    // A hidden editor still owns work on A. Let it save before following B.
    {
      const {dir, manifest} = project("editor");
      const one = await open(manifest);
      await one.page.evaluate(() => WaffleRevisionsUI.newFrom({}, null));
      await saveAll(one.page);
      const two = await open(manifest);
      const editor = await two.page.evaluateHandle(async () => {
        await WaffleLazy.need(["WaffleLibrary", "WaffleUIKit", "WaffleDocViews"]);
        const h = WaffleNavHost, project = h.project(), def = project.library.find(d => d.footprint && d.symbol);
        const ed = WaffleLibraryPanelUI.openSymbolEditor({project, currentProject:h.project, edit:h.edit, info:h.info}, def, {asTab:true});
        ed.change(() => { ed.meta.value = "Only A"; });
        WaffleDocViews.showCanvas();
        return ed;
      });
      await one.page.evaluate(() => WaffleRevisionsUI.newFrom({}, null));
      await saveAll(one.page);
      await host.deliver(two, fs.readdirSync(dir, {recursive:true}).map(String).filter(f => /\.(waffle|wsch|wpcb)$/.test(f)));
      await two.page.waitForFunction(() => /Finish editing/.test(WaffleNavHost.lastInfo()));
      assert.equal(await two.page.evaluate(() => WaffleNavHost.project().revision.letter), "A");
      await editor.evaluate(ed => ed.dialog.querySelector(".ui-split-foot-end button:last-child").click());
      assert.equal(await two.page.evaluate(() => WaffleNavHost.saveAll()), true);
      assert.deepEqual(await two.page.evaluate(async () => {
        await WaffleNavHost.folderProject().revisionStore();
        const p = WaffleNavHost.project(), R = WaffleRevisions;
        const edited = design => design.library.some(d => d.value === "Only A");
        return {open:p.revision.letter, changed:edited(p), kept:R.list(p).filter(r => edited(R.designOf(p, r.id))).map(r => r.letter)};
      }), {open:"B", changed:false, kept:["C"]});
      assert.deepEqual([one.errors, two.errors], [[], []], "no page error");
      await one.page.close(); await two.page.close();
    }

    // Undo cannot cross a saved transition, even before the worker and read lease settle.
    {
      const {manifest} = project("undo-publish"), one = await open(manifest);
      await one.page.evaluate(() => WaffleRevisionsUI.newFrom({}, null));
      await saveAll(one.page);
      const two = await open(manifest);
      await move(two.page, 50);
      await move(one.page, 100);
      await one.page.evaluate(() => WaffleRevisionsUI.newFrom({}, null));
      await saveAll(one.page);
      const observed = await two.page.evaluate(async () => {
        const h = WaffleNavHost, f = h.folderProject(), seen = [];
        const off = f.on((event, detail) => {
          if (event !== "loaded" || detail.id !== "pcb" || detail.purpose !== "disk") return;
          seen.push(h.project().revision.letter, h.undoSteps().history.length);
          queueMicrotask(() => {
            h.act("undo");
            const board = h.project().documents.find(d => d.kind === "pcb"), part = board.items.find(i => i.kind === "part");
            seen.push(part.x);
            h.edit(() => { part.x = 110; }, "Move", [{doc: board, items: [part]}]);
          });
        });
        try { await f.synchronize([], true); } finally { off(); }
        return [...seen, h.undoSteps().history.length];
      });
      assert.deepEqual(observed, ["B", 0, 100, 1], "the old Undo is gone, and the first edit on B remains undoable");
      await act(two.page, "undo");
      assert.equal(await partX(two.page), 100);
      await saveAll(two.page);
      const disk = await open(manifest);
      assert.equal(await partX(disk.page), 100);
      await disk.page.evaluate(() => WaffleNavHost.folderProject().revisionStore());
      assert.equal(await disk.page.evaluate(() => WaffleRevisions.designOf(WaffleNavHost.project(),"C")
        .documents.find(d => d.kind === "pcb").items.find(i => i.kind === "part").x), 50);
      for (const s of [one,two,disk]) { assert.deepEqual(s.errors,[]); await s.page.close(); }
    }
    // A document-only refresh has no manifest switch of its own. Undo can still
    // change its destination while the worker is decoding the incoming board.
    {
      const {manifest} = project("undo-decoding"), one = await open(manifest);
      await one.page.evaluate(() => WaffleRevisionsUI.newFrom({}, null));
      await saveAll(one.page);
      const two = await open(manifest), x = await partX(one.page);
      await one.page.evaluate(() => WaffleRevisionsUI.newFrom({}, null));
      await saveAll(one.page);
      await two.page.evaluate(() => WaffleNavHost.folderProject().synchronize([],true));
      await move(two.page,50);
      await saveAll(two.page);
      const observed = await one.page.evaluate(async () => {
        const h = WaffleNavHost, f = h.folderProject(), post = Worker.prototype.postMessage;
        let undone;
        Worker.prototype.postMessage = function(message, ...args) {
          const result = post.call(this,message,...args);
          if (message.op === "owner" && message.install === false && message.ref.id === "pcb") {
            Worker.prototype.postMessage = post;
            queueMicrotask(() => { h.act("undo"); undone = h.project().revision.letter; });
          }
          return result;
        };
        try { await f.synchronize([],true); } finally { Worker.prototype.postMessage = post; }
        return [undone,h.project().revision.letter,f.dirty,h.undoSteps().history.length];
      });
      assert.deepEqual(observed, ["A","A",true,1], "stale board leaves the local Undo and dirty revision intact");
      assert.equal(await partX(one.page),x);
      assert.equal(await one.page.evaluate(() => WaffleNavHost.saveAll()),false,"Save cannot commit the stale working change");
      await one.page.evaluate(() => WaffleNavHost.folderProject().synchronize([],true));
      assert.equal(await open_(one.page),"B");
      assert.equal(await partX(one.page),50);
      await saveAll(one.page);
      const disk = await open(manifest);
      assert.equal(await open_(disk.page),"B");
      assert.equal(await partX(disk.page),50);
      for (const s of [one,two,disk]) { assert.deepEqual(s.errors,[]); await s.page.close(); }
    }
    // ------------------------------------------------- the real Undo after a change read from disk (seals there)
    {
      const {dir, manifest} = project("undo");
      const one = await open(manifest);
      await one.page.evaluate(() => { const h = WaffleNavHost; h.edit(() => WaffleRevisions.start(h.project(), {}), "Start revision", [{fields: ["revision"]}]); });
      await one.page.evaluate(() => WaffleRevisionsUI.newFrom({}, null));
      await one.page.evaluate(() => WaffleRevisionsUI.switchDraft({}, "A"));
      await saveAll(one.page); // A open, B parked
      const two = await open(manifest);
      const sheetPart = (page, x) => page.evaluate(x => { const h = WaffleNavHost, sheet = h.project().documents.find(d => d.kind === "schematic"), part = sheet.items.find(i => i.kind === "part");
        h.edit(() => { part.x = x; }, "Move", [{doc: sheet, items: [part]}]); return part.id; }, x);
      const allFiles = () => fs.readdirSync(dir).filter(f => /\.(waffle|wsch|wpcb)$/.test(f));
      // 1. Window 2 changes C1 on A; window 1 moves R2 on A, opens B, saves; window 2 follows, edits B once, presses Undo.
      await sheetPart(two.page, 101.6);
      await move(one.page, (await partX(one.page)) + 2.54);
      await one.page.evaluate(() => WaffleRevisionsUI.switchDraft({}, "B"));
      await saveAll(one.page);
      await host.deliver(two, allFiles());
      await two.page.waitForFunction(() => WaffleRevisions.working(WaffleNavHost.project()).letter === "B", null, {timeout: 30000});
      assert.equal(await two.page.evaluate(() => WaffleNavHost.undoSteps().history.length), 0);
      await move(two.page, (await partX(two.page)) + 5.08);
      await act(two.page, "undo");
      const afterUndo = await two.page.evaluate(() => { const p = WaffleNavHost.project(), R = WaffleRevisions;
        return {open: R.working(p).letter, list: R.list(p).map(r => r.letter).sort()}; });
      assert.deepEqual(afterUndo, {open: "B", list: ["A", "C"]}, "the first Undo after a follow takes back the edit, not the follow");
      assert.deepEqual([one.errors, two.errors], [[], []], "no page error");
      await one.page.close(); await two.page.close();
    }
    {
      // 2. Window 1 opens B and saves; window 2 follows, changes C1 on B and saves (only a document changes); window 1
      // reads it: Undo stops there, so Undo does not take back the Open over window 2's saved edit.
      const {dir, manifest} = project("undo-read");
      const one = await open(manifest);
      await one.page.evaluate(() => { const h = WaffleNavHost; h.edit(() => WaffleRevisions.start(h.project(), {}), "Start revision", [{fields: ["revision"]}]); });
      await one.page.evaluate(() => WaffleRevisionsUI.newFrom({}, null));
      await one.page.evaluate(() => WaffleRevisionsUI.switchDraft({}, "A"));
      await saveAll(one.page); // A open, B parked
      const two = await open(manifest);
      const allFiles = () => fs.readdirSync(dir).filter(f => /\.(waffle|wsch|wpcb)$/.test(f));
      await one.page.evaluate(() => WaffleRevisionsUI.switchDraft({}, "B"));
      await saveAll(one.page);
      assert.ok(await one.page.evaluate(() => WaffleNavHost.undoSteps().history.length) > 0, "window 1 can undo its Open");
      await host.deliver(two, allFiles());
      await two.page.waitForFunction(() => WaffleRevisions.working(WaffleNavHost.project()).letter === "B", null, {timeout: 30000});
      await two.page.evaluate(() => { const h = WaffleNavHost, sheet = h.project().documents.find(d => d.kind === "schematic"), part = sheet.items.find(i => i.kind === "part");
        h.edit(() => { part.x = 111.76; }, "Move", [{doc: sheet, items: [part]}]); });
      const manifestBefore = fs.readFileSync(manifest, "utf8");
      await saveAll(two.page);
      assert.equal(fs.readFileSync(manifest, "utf8"), manifestBefore, "only a document changed");
      await host.deliver(one, allFiles());
      await one.page.waitForFunction(() => WaffleNavHost.project().documents.find(d => d.kind === "schematic").items.some(i => Math.abs(i.x - 111.76) < 1e-6), null, {timeout: 30000});
      assert.equal(await one.page.evaluate(() => WaffleNavHost.undoSteps().history.length), 0, "Undo is sealed at the change read from disk");
      assert.match(await status(one.page), /Undo starts again/);
      await act(one.page, "undo");
      await saveAll(one.page);
      const kept = await one.page.evaluate(() => ({open: WaffleRevisions.working(WaffleNavHost.project()).letter,
        moved: WaffleNavHost.project().documents.find(d => d.kind === "schematic").items.some(i => Math.abs(i.x - 111.76) < 1e-6)}));
      assert.deepEqual(kept, {open: "B", moved: true}, "window 2's saved edit stays, with B open");
      assert.match(fs.readFileSync(manifest, "utf8"), /"key":"revision","value":\{[^\n]*"letter":"B"/, "on disk B is open");
      assert.deepEqual([one.errors, two.errors], [[], []], "no page error");
    }

    // ------------------------------------------------- screenshots in the dark theme and on a touch screen
    if (screens) for (const [name, options] of [["dark", {theme: "dark"}], ["touch", {touch: true}]]) {
      const {manifest} = project(name);
      const {page} = await open(manifest, options);
      await act(page, "revisions");
      await revisions(page).getByRole("button", {name: "Start Rev A", exact: true}).click();
      await page.waitForFunction(() => WaffleNavHost.project().revision?.status === "draft");
      const notes = revisions(page).getByRole("textbox", {name: "Revision notes", exact: true});
      await notes.fill("Bench rework: " + "moved the regulator away from the sensor input and rerouted the analogue ground. ".repeat(6));
      await notes.blur();
      await revisions(page).getByRole("button", {name: "New draft", exact: true}).click();
      await page.waitForFunction(() => WaffleNavHost.project().revision?.letter === "B");
      await shot(page, name + "-4-long-notes");
      await rowAction(page, "Open Rev A and release it");
      await revisions(page).getByText("Not run yet.").waitFor();
      await shot(page, name + "-1-release-another-draft");
      await revisions(page).getByRole("button", {name: "Back", exact: true}).click();
      const label = revisions(page).getByRole("textbox", {name: "Label", exact: true});
      await label.fill("no good!");
      await label.press("Enter");
      await shot(page, name + "-3-label-refused");
      await close(page);
    }
    console.log("browser-drafts-switch: ok");
  } finally {
    for (const x of sessions) await x.close().catch(() => {});
    await browser.close();
    server.close();
    fs.rmSync(tmp, {recursive: true, force: true});
  }
}, {exit: true});
