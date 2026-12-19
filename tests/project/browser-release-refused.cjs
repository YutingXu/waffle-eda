"use strict";
// Release revision is refused until a saved project can keep a frozen revision (issue 577). Up to 0.8.6 a release
// looked successful and Save all said "Saved", but the frozen revision and its snapshot were never written or read
// back: a fresh window showed Rev A released and read-only, with no frozen revision. Real app in Chromium, with the
// folder grants on disk (tests/support/browser-folder-host.cjs), on a saved folder project with a draft Rev A:
//  - Project › Release revision… changes nothing, and Save all and a fresh window show what the window showed
//    (on 0.8.6 the release flow it opened is driven to the end, so this test shows the loss there);
//  - the command palette, a key binding and Board revisions… end in the same refusal, a proposal that freezes a
//    revision or marks one obsolete is refused, and the project's files stay byte for byte as they were;
//  - a project already saved as released with no frozen revision says what happened and what to do, writes
//    nothing on open, and New revision from A gives an editable Rev B.
// Run: node tests/project/browser-release-refused.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {chromium} = require("../support/playwright.cjs");
const {createStaticServer} = require("../support/browser-app-server.cjs");
const {folderHost, snapshot} = require("../support/browser-folder-host.cjs");

const repo = path.resolve(__dirname, "../..");
const REFUSED = "Revisions cannot be released in this version.";
const WHY = REFUSED + " A saved project does not keep the frozen copy yet, so a release would lock the design and leave no record. " +
  "Use Project › Git › Commit… or File › Save as Zip… to keep this state.";
const UNKEPT = "Rev A is marked released, but its frozen copy was not saved. This version cannot keep frozen revisions. " +
  "Start a new revision to continue editing.";

require("../support/async-suite.cjs")(async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "waffle-release-refused-")));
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
    return {working: R.working(p), frozen: R.list(p).map(r => r.letter + " " + r.status), locked: R.locked(p)};
  });
  const revisions = page => page.locator("dialog.revisions-dialog[open]");
  const close = async page => { await page.keyboard.press("Escape"); await revisions(page).waitFor({state: "detached"}); };
  // An attempt ends with the refusal on the status line and Board revisions open on its reason, without the release flow.
  const refused = async (page, how) => {
    const dialog = revisions(page);
    await dialog.waitFor();
    await page.waitForFunction(text => document.getElementById("status")?.textContent.includes(text), REFUSED, {timeout: 5000})
      .catch(() => { throw Error(how + ": the status line says " + REFUSED); });
    assert.equal((await dialog.locator(".ui-notice").innerText()).replace(/\s+/g, " ").trim(), WHY, how + ": Board revisions says why");
    assert.equal(await dialog.getByRole("button", {name: /^Run checks/}).count(), 0, how + ": no release flow opens");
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
    const saved = snapshot(dir), draft = fs.readFileSync(manifest, "utf8");

    // Project › Release revision…, as a person chooses it.
    page = await open();
    await page.locator('.menubar [data-menu="project"] > summary').click();
    await page.getByRole("menuitem", {name: "Release revision…", exact: true}).click();
    const dialog = revisions(page);
    await dialog.waitFor();
    if (await dialog.getByRole("button", {name: /^Run checks/}).count()) {
      // 0.8.6: the release flow, driven as a person would, without outputs.
      await dialog.locator("#rev-outputs").uncheck();
      await dialog.getByRole("button", {name: "Run checks again"}).waitFor({timeout: 180000});
      for (const why of await dialog.getByRole("textbox", {name: /^Reason to release despite/}).all()) await why.fill("Bench board");
      await dialog.getByRole("button", {name: "Release Rev A", exact: true}).click();
      await page.waitForFunction(() => WaffleNavHost.project().revisions?.length === 1, null, {timeout: 120000});
      await page.keyboard.press("Escape"); // back to the overview
      await close(page);
    } else await refused(page, "Project › Release revision…");
    const before = await shown(page);
    await saveAll(page);
    page = await open();
    assert.deepEqual(await shown(page), before, "Save all and a fresh window show the board revisions the window showed");
    assert.deepEqual(host.changed(saved, dir), [], "the attempt wrote nothing");

    // The command palette, a key binding and Board revisions….
    await act(page, "command-palette");
    const palette = page.getByRole("dialog", {name: "Quick search"});
    await palette.getByRole("combobox").fill("Release revision");
    await palette.getByRole("option").filter({hasText: "Release revision…"}).first().click();
    await refused(page, "The command palette");
    await page.evaluate(() => WaffleKeymap.setBindings("revision-release", [{key: "Alt+Shift+F9", when: ""}]));
    await page.keyboard.press("Alt+Shift+F9");
    await refused(page, "A key binding");
    await act(page, "revisions");
    const release = revisions(page).getByRole("button", {name: "Release Rev A…", exact: true});
    assert.ok(await release.isDisabled(), "Board revisions offers Release Rev A… disabled");
    assert.deepEqual(await release.evaluate(b => [b.getAttribute("data-tooltip") || b.title, b.getAttribute("aria-description")]), [REFUSED, REFUSED], "the disabled Release gives its reason");
    assert.equal((await revisions(page).locator(".ui-notice").innerText()).replace(/\s+/g, " ").trim(), WHY, "Board revisions says why without hovering");
    await close(page);
    // A proposal (scripts, macros, AI tools and reviewed .waffle-ai files apply one) that freezes Rev A.
    const proposal = await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleProposal"]);
      const h = WaffleNavHost, p = h.project(), next = structuredClone(p);
      WaffleRevisions.freeze(next, {letter: "A"});
      try { return WaffleProposal.applyChecked(p, WaffleProposal.build(p, next, {allowV1: false}).proposal, {validate: Waffle.validate, edit: (fn, _, touched, scope) => h.edit(fn, "Proposal", touched, scope)}); }
      catch (e) { return e.message; }
    });
    assert.match(String(proposal), /changes a frozen revision, which a saved project does not keep yet\. Revisions cannot be released in this version\.$/, "a proposal that releases is refused");
    assert.deepEqual(await shown(page), before, "nothing changed in the window");
    assert.equal(await page.evaluate(() => WaffleNavHost.folderProject().dirty), false, "nothing is left to save");
    await saveAll(page);
    assert.deepEqual(host.changed(saved, dir), [], "the project's files are byte for byte as before");

    // A project already saved as released, with no frozen revision (what a release in 0.8.0 to 0.8.6 left).
    fs.writeFileSync(manifest, draft.replace('"letter":"A","status":"draft"', '"letter":"A","status":"released"'));
    const broken = snapshot(dir);
    page = await open();
    const banner = page.locator(".revision-banner");
    await banner.getByRole("button", {name: "New revision from A", exact: true}).waitFor();
    await act(page, "revisions");
    assert.equal((await revisions(page).locator(".ui-notice").innerText()).replace(/\s+/g, " ").trim(), UNKEPT, "Board revisions says what happened and what to do");
    assert.equal(await revisions(page).getByText(/Release Rev A to freeze it/).count(), 0, "it no longer offers to release Rev A");
    assert.deepEqual(host.changed(broken, dir), [], "opening it writes nothing");
    await revisions(page).getByRole("button", {name: "New revision from A", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.project().revision?.letter === "B");
    const next = await shown(page);
    assert.deepEqual([next.working.letter, next.working.status, next.working.from, next.locked], ["B", "draft", "A", false], "New revision from A gives an editable Rev B");
    await close(page);

    // A frozen revision held in memory (a project converted from 1.x before its first save): obsolete is refused.
    const s = await host.session();
    sessions.push(s);
    page = s.page;
    await page.evaluate(async () => {
      const R = await WaffleLazy.need("WaffleRevisions"), q = structuredClone(WaffleNavHost.project());
      R.freeze(q, {letter: "A"});
      WaffleNavHost.replaceProject(q, {force: true, dirty: false});
    });
    await act(page, "revisions");
    const obsolete = revisions(page).getByRole("button", {name: "Mark Rev A obsolete", exact: true});
    assert.ok(await obsolete.isDisabled(), "Obsolete is disabled");
    assert.equal(await obsolete.evaluate(b => b.getAttribute("data-tooltip") || b.title), "Frozen revisions cannot be changed in this version.", "Obsolete gives its reason");
    await close(page);
    const status = await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleProposal"]);
      const h = WaffleNavHost, p = h.project(), next = structuredClone(p);
      WaffleRevisions.setStatus(next, "A", "obsolete");
      try { return WaffleProposal.applyChecked(p, WaffleProposal.build(p, next, {allowV1: false}).proposal, {validate: Waffle.validate, edit: (fn, _, touched, scope) => h.edit(fn, "Proposal", touched, scope)}); }
      catch (e) { return e.message; }
    });
    assert.match(String(status), /changes a frozen revision/, "a proposal that marks a revision obsolete is refused");
    assert.equal(await page.evaluate(() => WaffleRevisions.find(WaffleNavHost.project(), "A").status), "released", "Rev A stays released");
    for (const x of sessions) assert.deepEqual(x.errors, [], "no page errors");
    console.log("browser-release-refused: ok");
  } finally {
    for (const x of sessions) await x.close().catch(() => {});
    await browser.close();
    server.close();
    fs.rmSync(tmp, {recursive: true, force: true});
  }
}, {exit: true});
