"use strict";
// Several drafts of one board at once (issue 586). Real app in Chromium, with the folder grants on disk
// (tests/support/browser-folder-host.cjs), on a saved folder project, through Board revisions:
//  - New draft parks the open draft with its edits and opens a new one; Open on a parked draft switches back, as one
//    step that Undo and Redo take back and forth;
//  - Compare on a draft compares it with the open draft in the visual diff;
//  - Release… on a parked draft opens it and releases it; Delete asks first, and Undo brings the draft back;
//  - Save all writes the drafts, and a fresh window shows two parked drafts and opens each with its own design;
//  - a live collaboration session refuses New draft, Open and Delete, and nothing changes.
// SCREENS=<folder> saves a screenshot of the dialog in each state there.
// Run: node tests/project/browser-drafts.cjs
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {chromium} = require("../support/playwright.cjs");
const {createStaticServer} = require("../support/browser-app-server.cjs");
const {folderHost} = require("../support/browser-folder-host.cjs");

const repo = path.resolve(__dirname, "../..");
const LIVE = "Leave the live session to start, open, relabel, release or delete a draft: board revisions are not shared in a session, so the others would not have it.";
const GZIP = Buffer.from([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 2, 255]);
const packsOf = dir => fs.existsSync(path.join(dir, "assets")) ?
  fs.readdirSync(path.join(dir, "assets")).filter(name => fs.readFileSync(path.join(dir, "assets", name)).subarray(0, 10).equals(GZIP)) : [];

require("../support/async-suite.cjs")(async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "waffle-drafts-")));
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
    await s.page.evaluate(() => WaffleNavHost.requireProjectClosure({purpose: "release"})); // the board, to move a part on it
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
  const shot = async (page, name) => { if (process.env.SCREENS) await page.screenshot({path: path.join(process.env.SCREENS, name + ".png")}); };
  // The board's first part: where it is in the working design.
  // (A snapshot holds native records: a coordinate reads back at the native resolution, 1 nm.)
  const partX = page => page.evaluate(() => Math.round(WaffleNavHost.project().documents.find(d => d.kind === "pcb").items.find(i => i.kind === "part").x * 1e6) / 1e6);
  const at = x => Math.round(x * 1e6) / 1e6;
  const move = (page, x) => page.evaluate(x => {
    const h = WaffleNavHost, board = h.project().documents.find(d => d.kind === "pcb"), part = board.items.find(i => i.kind === "part");
    h.edit(() => { part.x = x; }, "Move", [{doc: board, items: [part]}]);
  }, x);
  const state = page => page.evaluate(() => {
    const p = WaffleNavHost.project(), R = WaffleRevisions;
    return {open: R.working(p).letter + " " + R.working(p).status, list: R.list(p).map(r => r.letter + " " + r.status)};
  });
  // A row action of the revisions table: the row's actions show on the hovered row.
  const rowAction = async (page, label) => {
    await revisions(page).locator("tbody tr").filter({has: page.locator(`[aria-label="${label}"]`)}).hover();
    await revisions(page).getByRole("button", {name: label, exact: true}).click();
  };
  const status = page => page.evaluate(() => document.getElementById("status")?.textContent || "");

  try {
    // Rev A, a draft, saved; then edited.
    let page = await open();
    await act(page, "revisions");
    await revisions(page).getByRole("button", {name: "Start Rev A", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.project().revision?.status === "draft");
    await shot(page, "1-first-draft");
    await close(page);
    await saveAll(page);
    const x0 = await partX(page);
    await move(page, at(x0 + 2.54));

    // New draft: Rev A is parked with its edit, Rev B opens with the same design; B is edited.
    await act(page, "revisions");
    await revisions(page).getByRole("button", {name: "New draft", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.project().revision?.letter === "B");
    assert.deepEqual(await state(page), {open: "B draft", list: ["A draft"]});
    assert.equal(await partX(page), at(x0 + 2.54), "the new draft starts from the working design");
    await shot(page, "2-parked-draft");
    await close(page);
    await move(page, at(x0 + 5.08));

    // Open Rev A: B is parked with its edit; Undo and Redo take the switch back and forth.
    await act(page, "revisions");
    await rowAction(page, "Open Rev A: Rev B is parked with its edits");
    await page.waitForFunction(() => WaffleNavHost.project().revision?.letter === "A");
    assert.deepEqual([await state(page), await partX(page)], [{open: "A draft", list: ["B draft"]}, at(x0 + 2.54)]);
    await close(page);
    await act(page, "undo");
    await page.waitForFunction(() => WaffleNavHost.project().revision?.letter === "B");
    assert.deepEqual([await state(page), await partX(page)], [{open: "B draft", list: ["A draft"]}, at(x0 + 5.08)], "Undo takes the switch back");
    await act(page, "redo");
    await page.waitForFunction(() => WaffleNavHost.project().revision?.letter === "A");
    assert.deepEqual([await state(page), await partX(page)], [{open: "A draft", list: ["B draft"]}, at(x0 + 2.54)], "Redo makes it again");

    // Compare Rev B with the open draft A in the visual diff.
    await act(page, "revisions");
    await rowAction(page, "Compare Rev B with another revision or the open draft");
    const picker = page.getByRole("dialog", {name: "Compare with a revision", exact: true});
    await picker.getByText("Rev A (open draft)").click();
    await page.waitForFunction(() => /changes? · Rev B/.test(document.getElementById("status")?.textContent || "") ||
      [...document.querySelectorAll(".dv-list *")].some(n => /moved|Moved/.test(n.textContent)), null, {timeout: 60000})
      .catch(async () => { throw Error("Compare Rev B with Rev A: " + await status(page)); });
    assert.doesNotMatch(await status(page), /No design changes/, "the two drafts differ");
    await page.evaluate(() => WaffleDiffView.close());

    // Release… on the parked Rev B: B opens (A is parked) and its release flow runs.
    await act(page, "revisions");
    await rowAction(page, "Open Rev B and release it");
    const dialog = revisions(page);
    await dialog.getByRole("button", {name: "Run checks", exact: true}).click();
    await dialog.getByRole("button", {name: "Run checks again"}).waitFor({timeout: 180000});
    await shot(page, "3-release-parked-draft");
    for (const why of await dialog.getByRole("textbox", {name: /^Reason to release despite/}).all()) await why.fill("Bench board");
    await dialog.locator("#rev-outputs").uncheck();
    await dialog.getByRole("button", {name: "Release Rev B", exact: true}).click();
    await page.waitForFunction(() => WaffleRevisions.find(WaffleNavHost.project(), "B")?.status === "released", null, {timeout: 120000});
    await page.keyboard.press("Escape");
    assert.deepEqual(await state(page), {open: "B released", list: ["A draft", "B released"]});
    // Rev C from the released B, then New draft: C is parked, D opens. Two parked drafts.
    await revisions(page).getByRole("button", {name: "New revision from B", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.project().revision?.letter === "C");
    await revisions(page).getByRole("button", {name: "New draft", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.project().revision?.letter === "D");
    assert.deepEqual(await state(page), {open: "D draft", list: ["A draft", "B released", "C draft"]});
    await shot(page, "4-two-parked-drafts");
    // Delete asks first; Undo brings the draft back.
    await rowAction(page, "Delete the draft Rev C");
    const ask = page.getByRole("dialog", {name: "Delete draft", exact: true});
    await ask.waitFor();
    await shot(page, "5-delete-confirmation");
    await ask.getByRole("button", {name: "Delete", exact: true}).click();
    await page.waitForFunction(() => !WaffleRevisions.find(WaffleNavHost.project(), "C"));
    await close(page);
    await act(page, "undo");
    await page.waitForFunction(() => WaffleRevisions.find(WaffleNavHost.project(), "C")?.status === "draft");

    // A live collaboration session refuses New draft, Open and Delete; nothing changes.
    await page.evaluate(() => { globalThis.__live = globalThis.WaffleCollabLive; globalThis.WaffleCollabLive = {...__live, active: () => true}; });
    const before = await state(page);
    await act(page, "revisions");
    for (const how of [() => revisions(page).getByRole("button", {name: "New draft", exact: true}).click(),
      () => rowAction(page, "Open Rev A: Rev D is parked with its edits"), () => rowAction(page, "Delete the draft Rev A")]) {
      await how();
      await page.waitForFunction(text => document.getElementById("status")?.textContent.includes(text), LIVE, {timeout: 5000});
      await page.evaluate(() => { document.getElementById("status").textContent = ""; });
    }
    assert.deepEqual(await state(page), before, "nothing changed");
    await page.evaluate(() => { globalThis.WaffleCollabLive = __live; delete globalThis.__live; });
    await close(page);

    // Save all, and a fresh window: two parked drafts, each opening with its own design.
    await saveAll(page);
    assert.ok(packsOf(dir).length >= 1, "the drafts are saved as chunk packs");
    const settings = fs.readFileSync(manifest, "utf8").split("\n").filter(Boolean).map(JSON.parse).filter(r => r.key?.startsWith("boardRevision."));
    assert.deepEqual(settings.map(r => r.value.entry.letter + " " + r.value.entry.status), ["A draft", "B released", "C draft"], "one setting per revision, parked drafts too");
    assert.ok(settings.every(r => r.value.packs.every(ref => packsOf(dir).includes(ref.sha256))), "every pack a revision names is there");
    page = await open();
    assert.deepEqual(await state(page), {open: "D draft", list: ["A draft", "B released", "C draft"]});
    await act(page, "revisions");
    await shot(page, "6-reopened");

    // Both sides are parked. Neither side may fall back to the open draft D.
    await rowAction(page, "Compare Rev A with another revision or the open draft");
    await page.getByRole("dialog", {name: "Compare with a revision", exact: true}).getByText(/^Rev C · Draft/).click();
    await page.waitForFunction(() => globalThis.WaffleDiffView?.session());
    const sides = await page.evaluate(() => {
      const {a, b} = WaffleDiffView.session();
      return [b, a].map(side => [side.label.split(" · ")[0], !!side.working]);
    });
    assert.deepEqual(sides, [["Rev A", false], ["Rev C", false]]);
    await page.evaluate(() => WaffleDiffView.close());
    await act(page, "revisions");
    await rowAction(page, "Open Rev A: Rev D is parked with its edits");
    await page.waitForFunction(() => WaffleNavHost.project().revision?.letter === "A", null, {timeout: 60000});
    assert.equal(await partX(page), at(x0 + 2.54), "Rev A opens with its own design");
    await rowAction(page, "Open Rev C: Rev A is parked with its edits");
    await page.waitForFunction(() => WaffleNavHost.project().revision?.letter === "C");
    assert.equal(await partX(page), at(x0 + 5.08), "Rev C opens with Rev B's design");
    await close(page);
    await saveAll(page);
    page = await open();
    assert.deepEqual(await state(page), {open: "C draft", list: ["B released", "D draft", "A draft"]}, "the switch is saved");
    // Two branches can release the same label. Show both even though a label-only lookup is ambiguous.
    const merged = await host.session();
    sessions.push(merged);
    assert.equal(await merged.page.evaluate(async () => {
      const R = await WaffleLazy.need("WaffleRevisions"), p = WaffleNavHost.project(), branch = Waffle.clone(p);
      R.freeze(p, {notes:"left"});
      p.revisions.push(R.freeze(branch, {notes:"right"}));
      Object.assign(p.revisionStore, branch.revisionStore);
      Waffle.validate(p);
      const ui = await WaffleLazy.need("WaffleRevisionsUI");
      await ui.open();
      return document.querySelectorAll("dialog.revisions-dialog tbody tr").length;
    }), 2);
    for (const x of sessions) assert.deepEqual(x.errors, [], "no page errors");
    console.log("browser-drafts: ok");
  } finally {
    for (const x of sessions) await x.close().catch(() => {});
    await browser.close();
    server.close();
    fs.rmSync(tmp, {recursive: true, force: true});
  }
}, {exit: true});
