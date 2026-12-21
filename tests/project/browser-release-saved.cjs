"use strict";
// A released revision survives Save all (issue 577). Up to 0.8.6 a release looked successful and Save all said "Saved",
// but the frozen revision was never written or read back; 0.8.7 refused releasing. Real app in Chromium, with the folder
// grants on disk (tests/support/browser-folder-host.cjs), on a saved folder project:
//  - Project › Release revision… runs the checks and freezes Rev A; Undo does not take a release back; Save all writes
//    Rev A's boardRevision setting and one chunk pack, and a fresh window shows Rev A released and read-only;
//  - Compare with Rev A reads the pack on demand and finds no change; Rev B, from A with an edit, released through the
//    command palette, adds a second pack holding only what changed; Obsolete on Rev A is saved too;
//  - in a fresh window, Release with no Compare first reads the packs itself; undo, save, reopen and redo keep it;
//  - a live collaboration session refuses releasing, and nothing changes;
//  - a missing chunk pack leaves its revision unavailable with the reason; the project opens, edits, saves, releases
//    the next revision and saves as a ZIP;
//  - a project saved as released without its frozen copy (0.8.0 to 0.8.6) says what happened, writes nothing on open,
//    and New revision from A gives an editable Rev B.
// Run: node tests/project/browser-release-saved.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {chromium} = require("../support/playwright.cjs");
const {createStaticServer} = require("../support/browser-app-server.cjs");
const {folderHost, snapshot} = require("../support/browser-folder-host.cjs");

const repo = path.resolve(__dirname, "../..");
const UNKEPT = "Rev A is marked released, but its frozen copy was not saved: Waffle 0.8.0 to 0.8.6 did not keep it. " +
  "Start a new revision to continue editing.";
const LIVE = "Leave the live session to release a revision: board revisions are not shared in a session, so the other editors would not have it.";
const GZIP = Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 2, 255]);
const packsOf = dir => fs.existsSync(path.join(dir, "assets")) ?
  fs.readdirSync(path.join(dir, "assets")).filter(name => fs.readFileSync(path.join(dir, "assets", name)).subarray(0, 10).equals(GZIP)).sort() : [];
const revisionsOf = file => Object.entries(settingsOf(file)).filter(([key, value]) => key.startsWith("boardRevision.") && value.format === "waffle-revision-2").map(([, value]) => value)
  .sort((a, b) => a.order < b.order ? -1 : 1);
const settingsOf = file => Object.fromEntries(fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))
  .filter(row => row.kind === "projectSetting").map(row => [row.key, row.value]));

require("../support/async-suite.cjs")(async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "waffle-release-saved-")));
  const dir = path.join(tmp, "project"), manifest = path.join(dir, "Sensor.waffle");
  fs.cpSync(path.join(repo, "mcp/examples/sensor-interface"), dir, {recursive: true});
  fs.renameSync(path.join(dir, "Board.waffle"), manifest);
  const server = createStaticServer({root: path.join(repo, "app"), decode: true, requireFile: true});
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  const host = folderHost(browser, {url: "http://127.0.0.1:" + server.address().port + "/index.html"});
  const sessions = [];
  const open = async () => {
    host.pick(manifest);
    const s = await host.session();
    sessions.push(s);
    await s.page.evaluate(() => { WafflePower.setMode("always"); WaffleNavHost.act("open"); });
    await s.page.waitForFunction(() => { const f = WaffleNavHost.folderProject?.(); return f && f.hasPresented(f.activeId); }, null, {timeout: 30000});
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
  // What the window shows of its board revisions.
  const shown = page => page.evaluate(async () => {
    const p = WaffleNavHost.project(), R = globalThis.WaffleRevisions || await WaffleLazy.need("WaffleRevisions");
    return {working: R.working(p), frozen: R.list(p).map(r => r.letter + " " + r.status), locked: WaffleRevisionRecord.locked(p)};
  });
  const revisions = page => page.locator("dialog.revisions-dialog[open]");
  const close = async page => { await page.keyboard.press("Escape"); await revisions(page).waitFor({state: "detached"}); };
  const shot = async (page, name) => { if (process.env.SCREENS) await page.screenshot({path: path.join(process.env.SCREENS, name + ".png")}); };
  // The release flow of Board revisions, without outputs: the checks run, failures get a reason, the design freezes.
  const release = async (page, letter) => {
    const dialog = revisions(page);
    await dialog.waitFor();
    await dialog.locator("#rev-outputs").uncheck();
    await dialog.getByRole("button", {name: "Run checks again"}).waitFor({timeout: 180000});
    for (const why of await dialog.getByRole("textbox", {name: /^Reason to release despite/}).all()) await why.fill("Bench board");
    await dialog.getByRole("button", {name: "Release Rev " + letter, exact: true}).click();
    await page.waitForFunction(letter => WaffleNavHost.project().revisions?.some(r => r.letter === letter), letter, {timeout: 120000});
    await page.keyboard.press("Escape"); // back to the overview
    await close(page);
  };

  try {
    // A saved folder project with a draft Rev A and no frozen revision.
    let page = await open();
    await act(page, "revisions");
    await revisions(page).getByRole("button", {name: "Start Rev A", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.project().revision?.status === "draft");
    await close(page);
    await saveAll(page);
    const draft = fs.readFileSync(manifest, "utf8");
    assert.deepEqual(packsOf(dir), [], "a draft has no frozen copy");

    // The same project object can hold two drafts with different versions of a named job.
    {
      const other = await open(), dialog = other.locator("dialog.rel-dialog[open]");
      const notes = dialog.getByLabel("Release notes"), name = dialog.getByLabel("Job set name");
      const saveJob = kind => other.evaluate(kind => {
        const h = WaffleNavHost;
        h.edit(() => WaffleOutputJobs.save(h.project(), {name:"Build", outputs:[{kind}]}), "Save job", [{fields:["outputJobs"]}]);
      }, kind);
      await other.evaluate(async () => {
        await WaffleLazy.need(["WaffleRevisionsUI", "WaffleOutputJobs"]);
        await WaffleNavHost.requireProjectClosure({purpose:"release"});
      });
      await saveJob("bom");
      await other.evaluate(() => WaffleRevisionsUI.newFrom({}, null));
      assert.equal((await shown(other)).working.letter, "B");
      await saveJob("readme");
      await act(other, "output-jobs");
      await dialog.getByRole("tab", {name:"Pre-flight"}).click();
      await notes.fill("Only B");
      await name.fill("B unsaved");
      const dismiss = async () => {
        await other.keyboard.press("Escape");
        await dialog.waitFor({state:"detached"});
      };
      await dismiss();
      await act(other, "output-jobs");
      assert.equal(await notes.inputValue(), "Only B");
      assert.equal(await name.inputValue(), "B unsaved");
      await dismiss();
      await other.evaluate(() => WaffleRevisionsUI.switchDraft({}, "A"));
      assert.equal((await shown(other)).working.letter, "A");
      await act(other, "output-jobs");
      await dialog.getByRole("tab", {name:"Pre-flight"}).click();
      assert.equal(await notes.inputValue(), "");
      assert.equal(await name.inputValue(), "Build");
      await dialog.getByRole("tab", {name:"Outputs"}).click();
      await dialog.locator('article[data-kind="bom"]').waitFor();
      await dismiss();
      await saveJob("notes");
      await act(other, "output-jobs");
      await dialog.locator('article[data-kind="notes"]').waitFor();
      await other.evaluate(() => WaffleRevisionsUI.switchDraft({}, "B"));
      assert.equal((await shown(other)).working.letter, "B");
      assert.equal(await dialog.count(), 0, "switching drafts closes the open release dialog");
      await act(other, "output-jobs");
      await dialog.locator('article[data-kind="readme"]').waitFor();
      const session = sessions.pop();
      await session.close();
      assert.deepEqual(session.errors, [], "no page errors while switching drafts");
    }

    // Project › Release revision…, as a person chooses it, then Save all.
    await page.locator('.menubar [data-menu="project"] > summary').click();
    await page.getByRole("menuitem", {name: "Release revision…", exact: true}).click();
    await release(page, "A");
    const released = await shown(page);
    assert.deepEqual([released.working.status, released.frozen, released.locked], ["released", ["A released"], true]);
    // A release is a point Undo does not cross: Rev A stays, and its label is never free again.
    await act(page, "undo");
    assert.deepEqual(await shown(page), released, "Undo does not take a release back");
    // Any edit that adds a released revision (a proposal, a merge, a restored version: the editor's one seal point).
    {
      const before = await page.evaluate(() => { const h = WaffleNavHost; WaffleRevisionRecord.allow(() => h.edit(() => { h.project().notes = "a step to undo"; }, "Notes", [{fields: ["notes"]}]), h.project()); return h.project().notes; });
      assert.equal(before, "a step to undo");
      const other = await page.evaluate(() => {
        const h = WaffleNavHost, p = h.project();
        WaffleRevisionRecord.allow(() => h.edit(() => { p.revisions = [...p.revisions, {...p.revisions[0], id: "by-a-proposal", letter: "AP"}]; }, "Apply proposal", [{fields: ["revisions"]}]), p);
        h.act("undo");
        return {letters: h.project().revisions.map(r => r.letter), notes: h.project().notes};
      });
      assert.deepEqual(other, {letters: ["A", "AP"], notes: "a step to undo"}, "Undo stops at it, whatever made the release");
      await page.evaluate(() => { const h = WaffleNavHost; WaffleRevisionRecord.allow(() => h.edit(() => { h.project().revisions = h.project().revisions.filter(r => r.id !== "by-a-proposal"); delete h.project().notes; }, "Test cleanup", [{fields: ["revisions", "notes"]}]), h.project()); });
    }
    await saveAll(page);
    const [packA] = packsOf(dir), saved = revisionsOf(manifest);
    assert.ok(packA, "Save all writes one chunk pack");
    assert.deepEqual(saved.map(v => [v.format, v.entry.letter, v.packs.map(r => r.sha256)]), [["waffle-revision-2", "A", [packA]]]);
    assert.match(fs.readFileSync(manifest, "utf8"), /^\{"kind":"project","formatVersion":"2\.0"/, "the manifest stays 2.0");

    // A fresh window: Rev A released and read-only; Compare reads the pack on demand and finds nothing changed.
    page = await open();
    assert.deepEqual(await shown(page), released, "a fresh window shows the board revisions the window showed");
    assert.equal(await page.evaluate(() => "revisionStore" in WaffleNavHost.project()), false, "opening reads no pack");
    await act(page, "revisions");
    // Compare on a row picks what to compare with: here the working design.
    await revisions(page).locator("tbody tr").filter({has: page.locator('[aria-label="Compare Rev A with another revision or the open draft"]')}).hover();
    await revisions(page).getByRole("button", {name: "Compare Rev A with another revision or the open draft", exact: true}).click();
    await page.getByRole("dialog", {name: "Compare with a revision", exact: true}).getByText("Rev A (working, released)").click();
    await page.waitForFunction(() => document.querySelector(".dv-empty, .ui-empty.dv-empty")?.textContent?.includes("No changes"), null, {timeout: 60000})
      .catch(async () => { throw Error("Compare with Rev A: " + await page.evaluate(() => document.getElementById("status")?.textContent)); });
    assert.equal(await page.evaluate(() => Object.keys(WaffleNavHost.project().revisionStore || {}).length > 0), true, "Compare read the pack");
    assert.equal(await page.evaluate(() => WaffleNavHost.folderProject().dirty), false, "reading the pack is no edit");
    await page.keyboard.press("Escape");

    // An identical project in another tab must not receive the pending Start from A edit.
    const switched = await page.evaluate(async () => {
      const h = WaffleNavHost, p = h.project(), read = h.requireRevisions, copy = JSON.parse(JSON.stringify(p));
      let message;
      h.requireRevisions = async () => {
        await read();
        if (!await h.openProject(copy, {dirty:false})) throw Error("Could not open the duplicate project");
      };
      try {
        const result = await WaffleRevisionsUI.newFrom({info: text => { message = text; }}, p.revisions[0].id);
        return {result, message, duplicate: h.project() === copy, letters: [p.revision.letter, copy.revision.letter]};
      } finally {
        h.requireRevisions = read;
        if (h.project() === copy) h.closeProjectEntry();
      }
    });
    assert.equal(switched.duplicate, true);
    assert.equal(switched.result, null);
    assert.match(switched.message, /design changed/);
    assert.deepEqual(switched.letters, ["A", "A"]);

    // Rev B from A, a part moved, released through the command palette: a second pack with only what changed.
    await act(page, "revisions");
    await revisions(page).getByRole("button", {name: "New revision from A", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.project().revision?.letter === "B");
    await close(page);
    await page.evaluate(() => {
      const h = WaffleNavHost, board = h.project().documents.find(d => d.kind === "pcb"), part = board.items.find(i => i.kind === "part");
      h.activate?.(board.id);
      h.edit(() => { part.x += 2.54; }, "Move", [{doc: board, items: [part]}]);
    });
    await act(page, "command-palette");
    const palette = page.getByRole("dialog", {name: "Quick search"});
    await palette.getByRole("combobox").fill("Release revision");
    await palette.getByRole("option").filter({hasText: "Release revision…"}).first().click();
    await release(page, "B");
    await saveAll(page);
    const packs = packsOf(dir);
    assert.equal(packs.length, 2, "Rev B adds a pack");
    assert.ok(packs.includes(packA), "Rev A's pack stays as it is");
    const packB = packs.find(p => p !== packA);
    assert.ok(fs.statSync(path.join(dir, "assets", packB)).size < fs.statSync(path.join(dir, "assets", packA)).size, "Rev B's pack holds only what changed");

    // Obsolete on Rev A, saved; a fresh window shows it and compares A with B from the packs.
    await act(page, "revisions");
    // Row actions show on the selected or hovered row.
    await revisions(page).locator("tbody tr").filter({has: page.locator('[aria-label="Mark Rev A obsolete"]')}).hover();
    await revisions(page).getByRole("button", {name: "Mark Rev A obsolete", exact: true}).click();
    await page.waitForFunction(() => WaffleRevisions.find(WaffleNavHost.project(), "A").status === "obsolete");
    await close(page);
    await saveAll(page);
    const before = await shown(page);
    page = await open();
    assert.deepEqual(await shown(page), before);
    assert.deepEqual(before.frozen, ["A obsolete", "B released"]);
    // A fresh window, no Compare first: Release reads the packs itself, and Rev C's save keeps A's and B's packs.
    await act(page, "revisions");
    await revisions(page).getByRole("button", {name: "New revision from B", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.project().revision?.letter === "C");
    await close(page);
    await page.evaluate(() => { WaffleNavHost.project().revision.notes = "fresh"; });
    await page.locator('.menubar [data-menu="project"] > summary').click();
    await page.getByRole("menuitem", {name: "Release revision…", exact: true}).click();
    await release(page, "C");
    await act(page, "undo");
    await saveAll(page);
    page = await open();
    assert.deepEqual((await shown(page)).frozen, ["A obsolete", "B released", "C released"], "undo, save and reopen keep Rev C");
    await act(page, "redo");
    assert.deepEqual((await shown(page)).frozen, ["A obsolete", "B released", "C released"], "and redo has nothing to bring back");
    assert.ok(revisionsOf(manifest).every(v => v.packs.every(r => packsOf(dir).includes(r.sha256))), "every pack a revision names is there");
    const compared = await page.evaluate(async () => {
      await WaffleLazy.need("WaffleDiff");
      await WaffleNavHost.requireRevisions();
      return WaffleRevisions.headless("compare_revisions", WaffleNavHost.project(), {before: "A", after: "B"}).identical;
    });
    assert.equal(compared, false, "Rev A and Rev B read back as they were frozen");

    // A live collaboration session refuses releasing, and nothing changes.
    await act(page, "revisions");
    await revisions(page).getByRole("button", {name: "New revision from C", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.project().revision?.letter === "D");
    await revisions(page).getByRole("button", {name: "Release Rev D…", exact: true}).click();
    await revisions(page).getByRole("button", {name: "Run checks", exact: true}).click();
    await revisions(page).getByRole("button", {name: "Run checks again"}).waitFor({timeout: 180000});
    await page.evaluate(() => { globalThis.__live = globalThis.WaffleCollabLive; globalThis.WaffleCollabLive = {...__live, active: () => true}; });
    for (const why of await revisions(page).getByRole("textbox", {name: /^Reason to release despite/}).all()) await why.fill("Bench board");
    await revisions(page).getByRole("button", {name: "Release Rev D", exact: true}).click();
    await revisions(page).getByText(LIVE).waitFor();
    assert.equal(await page.evaluate(() => WaffleNavHost.project().revisions.length), 3, "nothing was released");
    await page.evaluate(() => { globalThis.WaffleCollabLive = __live; delete globalThis.__live; });
    // An edit the editor refuses (a read-only document, a collaboration lock, a mirrored window) releases nothing, says
    // so, and leaves Undo as it was (review 2, P2).
    const refusing = await page.evaluate(() => { const h = WaffleNavHost; globalThis.__edit = h.edit; h.edit = () => false; return h.edit !== __edit; });
    assert.ok(refusing, "the test can make the editor refuse");
    const sealsBefore = await page.evaluate(() => { let n = 0; const h = WaffleNavHost, s = h.sealHistory; h.sealHistory = () => { n++; return s(); }; globalThis.__seals = () => n; return 0; });
    await revisions(page).getByRole("button", {name: "Release Rev D", exact: true}).click();
    await revisions(page).getByText(/^Rev D was not released: this window can't change the design now/).waitFor();
    assert.equal(await page.evaluate(() => WaffleNavHost.project().revisions.length), 3, "nothing was released");
    assert.equal(await page.evaluate(() => __seals()), sealsBefore, "and Undo was not sealed");
    await page.evaluate(() => { WaffleNavHost.edit = __edit; delete globalThis.__edit; });
    await page.keyboard.press("Escape");
    await close(page);
    await saveAll(page);

    // #655: the review of a release needs the earlier packs it shares. Apply selected must keep
    // the working status and frozen copy together.
    const proposal = await page.evaluate(async () => {
      await WaffleLazy.need("WaffleProposal");
      const h = WaffleNavHost, project = h.project(), after = Waffle.clone(project);
      WaffleRevisions.freeze(after, {files: await h.designFiles()});
      const {proposal} = WaffleProposal.build(project, after, {source_sha256: await h.folderProject().verifySavedVersion()});
      return {...proposal, format2_base: {project_id: project.id}};
    });
    page = await open();
    await page.evaluate(async proposal => {
      const h = WaffleNavHost, AI = await WaffleLazy.need("WaffleAI");
      AI.open({project: h.project(), currentProject: h.project, folderProject: h.folderProject(), edit: h.edit,
        pickFile: () => new File([JSON.stringify(proposal)], "release.waffle-ai")});
    }, proposal);
    await page.getByRole("button", {name: "Review proposal…"}).click();
    const review = page.getByRole("dialog", {name: "Review proposed edits"}), unchanged = await shown(page);
    for (const [name, reason] of [[/^Project · revisions /, /Rev D needs its frozen copy/], [/^Project · revision\.status /, /Rev D is still a draft/]]) {
      const box = review.getByRole("checkbox", {name});
      await box.uncheck();
      await review.getByRole("button", {name: "Apply selected"}).click();
      await review.getByText(reason).waitFor();
      assert.deepEqual(await shown(page), unchanged);
      assert.equal(await page.evaluate(() => WaffleNavHost.folderProject().dirty), false);
      await box.check();
    }
    await review.getByRole("button", {name: "Close"}).click();

    // A missing chunk pack: the project opens and works; that revision is unavailable, with the reason.
    const lostPack = revisionsOf(manifest).find(v => v.entry.letter === "B").packs.find(r => !revisionsOf(manifest)[0].packs.some(a => a.sha256 === r.sha256));
    fs.renameSync(path.join(dir, "assets", lostPack.sha256), path.join(tmp, "lost-pack"));
    page = await open();
    await act(page, "revisions");
    await revisions(page).getByText(/^Rev B is unavailable: its frozen copy \(assets\/[0-9a-f]{12}…\) is missing\. Restore the project's assets folder/).waitFor({timeout: 60000});
    await shot(page, "unavailable-revision");
    assert.ok(!(await revisions(page).locator('[aria-label="Compare Rev B with another revision or the open draft"]').count()), "no Compare on an unavailable revision");
    await revisions(page).getByRole("button", {name: "Release Rev D…", exact: true}).click();
    await revisions(page).getByRole("button", {name: "Run checks", exact: true}).click();
    await release(page, "D");
    await saveAll(page);
    assert.deepEqual(revisionsOf(manifest).map(v => v.entry.letter), ["A", "B", "C", "D"], "Rev B is kept, Rev D saved");
    assert.equal(await page.evaluate(async () => (await WaffleNavHost.folderProject().verifySavedVersion()).length), 64, "the saved version checks");
    fs.renameSync(path.join(tmp, "lost-pack"), path.join(dir, "assets", lostPack.sha256));

    // A revision a newer Waffle wrote (a tag this build does not know) with its own pack: unavailable here, kept as it is,
    // and Save As copies its record and its pack.
    const futurePack = Buffer.from("a newer Waffle's pack"), futureSha = require("node:crypto").createHash("sha256").update(futurePack).digest("hex");
    fs.writeFileSync(path.join(dir, "assets", futureSha), futurePack);
    {
      const [head, ...rows] = fs.readFileSync(manifest, "utf8").split("\n").filter(Boolean);
      rows.push(JSON.stringify({kind: "projectSetting", id: "future-revision", key: "boardRevision.future", value: {format: "waffle-revision-9", order: "z",
        entry: {id: "future", letter: "Q"}, packs: [{byteLength: futurePack.length, mediaType: "application/vnd.waffle.revision-chunks+zstd", sha256: futureSha}]}}));
      rows.sort((a, b) => JSON.parse(a).id < JSON.parse(b).id ? -1 : 1);
      fs.writeFileSync(manifest, [head, ...rows].join("\n") + "\n");
    }

    // Save As with an unsaved release: Rev E released and not saved, then Save As a new folder. The copy holds every
    // revision with the packs it reads, and a fresh window reads Rev E back as it was frozen.
    page = await open();
    await act(page, "revisions");
    await revisions(page).getByRole("button", {name: "New revision from D", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.project().revision?.letter === "E");
    await revisions(page).getByRole("button", {name: "Release Rev E…", exact: true}).click();
    await revisions(page).getByRole("button", {name: "Run checks", exact: true}).click();
    await release(page, "E");
    const copy = path.join(tmp, "copy", "Bench copy.waffle");
    host.create(() => copy);
    const grant = await page.evaluate(() => WaffleNavHost.folderProject().grant);
    await page.evaluate(() => WaffleNavHost.act("save-as"));
    await page.waitForFunction(grant => { const f = WaffleNavHost.folderProject?.(); return f && f.grant !== grant && !f.pendingSave && !f.dirty; }, grant, {timeout: 60000});
    const copied = revisionsOf(copy);
    assert.deepEqual(copied.map(v => v.entry.letter), ["A", "B", "C", "D", "E"]);
    assert.ok(copied.every(v => v.packs.every(r => fs.existsSync(path.join(path.dirname(copy), "assets", r.sha256)))), "the copy holds every pack");
    assert.ok(copied.every(v => (v.entry.assets || []).every(r => fs.existsSync(path.join(path.dirname(copy), "assets", r.sha256)))), "and every asset a revision names");
    assert.ok(fs.readFileSync(copy, "utf8").includes('"key":"boardRevision.future"'), "the newer revision's record is copied");
    assert.deepEqual(fs.readFileSync(path.join(path.dirname(copy), "assets", futureSha)), futurePack, "and its pack, byte for byte");
    host.pick(copy);
    const fresh = await host.session();
    sessions.push(fresh);
    await fresh.page.evaluate(() => { WafflePower.setMode("always"); WaffleNavHost.act("open"); });
    await fresh.page.waitForFunction(() => { const f = WaffleNavHost.folderProject?.(); return f && f.hasPresented(f.activeId); }, null, {timeout: 30000});
    assert.equal(await fresh.page.evaluate(async () => {
      await WaffleLazy.need("WaffleDiff"); await WaffleNavHost.requireProjectClosure({purpose: "release"}); await WaffleNavHost.requireRevisions();
      return WaffleRevisions.headless("compare_revisions", WaffleNavHost.project(), {before: "E"}).identical;
    }), true, "Rev E reads back from the copy as it was frozen");

    // The folder loses its revisions while a window is open (a checkout of a commit from before the first release): the
    // window follows, says which revisions the folder no longer has, and saves (review 2, P2).
    {
      page = await open();
      await page.evaluate(() => WaffleNavHost.requireRevisions());
      const kept = fs.readFileSync(manifest, "utf8").split("\n").filter(line => line && !line.includes('"key":"boardRevision.'));
      fs.writeFileSync(manifest, kept.join("\n") + "\n");
      await host.deliver(sessions.at(-1), [path.basename(manifest)]);
      await page.waitForFunction(() => (document.getElementById("status")?.textContent || "").includes("no longer has Rev"), null, {timeout: 30000});
      assert.equal(await page.evaluate(() => WaffleNavHost.project().revisions), undefined, "the window has no revision the folder lost");
      await act(page, "revisions");
      await revisions(page).getByRole("button", {name: /^New revision from /}).click();
      await page.waitForFunction(() => WaffleNavHost.project().revision?.letter === "E");
      await close(page);
      await saveAll(page);
      assert.ok(!fs.readFileSync(manifest, "utf8").includes("boardRevision."), "and its next save writes none back");
    }

    // A project already saved as released, with no frozen revision (what a release in 0.8.0 to 0.8.6 left).
    fs.rmSync(path.join(dir, "assets"), {recursive: true, force: true});
    fs.writeFileSync(manifest, draft.replace('"letter":"A","status":"draft"', '"letter":"A","status":"released"'));
    const broken = snapshot(dir);
    page = await open();
    const banner = page.locator(".revision-banner");
    await banner.getByRole("button", {name: "New revision from A", exact: true}).waitFor();
    await act(page, "revisions");
    assert.equal((await revisions(page).locator(".ui-notice").innerText()).replace(/\s+/g, " ").trim(), UNKEPT, "Board revisions says what happened and what to do");
    assert.deepEqual(host.changed(broken, dir), [], "opening it writes nothing");
    await revisions(page).getByRole("button", {name: "New revision from A", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.project().revision?.letter === "B");
    const next = await shown(page);
    assert.deepEqual([next.working.letter, next.working.status, next.working.from, next.locked], ["B", "draft", "A", false], "New revision from A gives an editable Rev B");
    await close(page);
    for (const x of sessions) assert.deepEqual(x.errors, [], "no page errors");
    console.log("browser-release-saved: ok");
  } finally {
    for (const x of sessions) await x.close().catch(() => {});
    await browser.close();
    server.close();
    fs.rmSync(tmp, {recursive: true, force: true});
  }
}, {exit: true});
