"use strict";
// A released revision survives Save all (issue 577). Up to 0.8.6 a release looked successful and Save all said "Saved",
// but the frozen revision was never written or read back; 0.8.7 refused releasing. Real app in Chromium, with the folder
// grants on disk (tests/support/browser-folder-host.cjs), on a saved folder project:
//  - Project › Release revision… runs the checks and freezes Rev A; Save all writes the revisionEntries and
//    revisionPacks settings and one chunk pack, and a fresh window shows Rev A released and read-only;
//  - Compare with Rev A reads the pack on demand and finds no change; Rev B, from A with an edit, released through the
//    command palette, adds a second pack holding only what changed; Obsolete on Rev A is saved too;
//  - a live collaboration session refuses releasing, and nothing changes;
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
const LIVE = "Leave the live session to release a revision: the frozen copy cannot be shared with the other editors yet.";
const packsOf = dir => fs.existsSync(path.join(dir, "assets")) ?
  fs.readdirSync(path.join(dir, "assets")).filter(name => fs.readFileSync(path.join(dir, "assets", name)).subarray(32, 33).toString() === " ").sort() : [];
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
    return {working: R.working(p), frozen: R.list(p).map(r => r.letter + " " + r.status), locked: R.locked(p)};
  });
  const revisions = page => page.locator("dialog.revisions-dialog[open]");
  const close = async page => { await page.keyboard.press("Escape"); await revisions(page).waitFor({state: "detached"}); };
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

    // Project › Release revision…, as a person chooses it, then Save all.
    await page.locator('.menubar [data-menu="project"] > summary').click();
    await page.getByRole("menuitem", {name: "Release revision…", exact: true}).click();
    await release(page, "A");
    const released = await shown(page);
    assert.deepEqual([released.working.status, released.frozen, released.locked], ["released", ["A released"], true]);
    await saveAll(page);
    const [packA] = packsOf(dir), settings = settingsOf(manifest);
    assert.ok(packA, "Save all writes one chunk pack");
    assert.deepEqual([settings.revisionEntries.map(r => r.letter), settings.revisionPacks.map(r => r.sha256)], [["A"], [packA]]);
    assert.match(fs.readFileSync(manifest, "utf8"), /^\{"kind":"project","formatVersion":"2\.0"/, "the manifest stays 2.0");

    // A fresh window: Rev A released and read-only; Compare reads the pack on demand and finds nothing changed.
    page = await open();
    assert.deepEqual(await shown(page), released, "a fresh window shows the board revisions the window showed");
    assert.equal(await page.evaluate(() => "revisionStore" in WaffleNavHost.project()), false, "opening reads no pack");
    await act(page, "revisions");
    await revisions(page).getByRole("button", {name: "Compare Rev A with the working design", exact: true}).click();
    await page.waitForFunction(() => document.querySelector(".dv-empty, .ui-empty.dv-empty")?.textContent?.includes("No changes"), null, {timeout: 60000})
      .catch(async () => { throw Error("Compare with Rev A: " + await page.evaluate(() => document.getElementById("status")?.textContent)); });
    assert.equal(await page.evaluate(() => Object.keys(WaffleNavHost.project().revisionStore || {}).length > 0), true, "Compare read the pack");
    assert.equal(await page.evaluate(() => WaffleNavHost.folderProject().dirty), false, "reading the pack is no edit");
    await page.keyboard.press("Escape");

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
    const compared = await page.evaluate(async () => {
      await WaffleLazy.need("WaffleDiff");
      await WaffleNavHost.requireRevisions();
      return WaffleRevisions.headless("compare_revisions", WaffleNavHost.project(), {before: "A", after: "B"}).identical;
    });
    assert.equal(compared, false, "Rev A and Rev B read back as they were frozen");

    // A live collaboration session refuses releasing, and nothing changes.
    await act(page, "revisions");
    await revisions(page).getByRole("button", {name: "New revision from B", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.project().revision?.letter === "C");
    await revisions(page).getByRole("button", {name: "Release Rev C…", exact: true}).click();
    await revisions(page).getByRole("button", {name: "Run checks", exact: true}).click();
    await revisions(page).getByRole("button", {name: "Run checks again"}).waitFor({timeout: 180000});
    await page.evaluate(() => { globalThis.__live = globalThis.WaffleCollabLive; globalThis.WaffleCollabLive = {...__live, active: () => true}; });
    for (const why of await revisions(page).getByRole("textbox", {name: /^Reason to release despite/}).all()) await why.fill("Bench board");
    await revisions(page).getByRole("button", {name: "Release Rev C", exact: true}).click();
    await revisions(page).getByText(LIVE).waitFor();
    assert.equal(await page.evaluate(() => WaffleNavHost.project().revisions.length), 2, "nothing was released");
    await page.evaluate(() => { globalThis.WaffleCollabLive = __live; delete globalThis.__live; });
    await page.keyboard.press("Escape");
    await close(page);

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
