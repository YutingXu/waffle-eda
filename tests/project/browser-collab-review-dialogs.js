"use strict";
// The collaboration and review dialogs on the one builder, in a real browser: where focus starts, what Enter and
// Escape do (as before the rebuild), and that each one's main action does its work, its required field counts and
// its buttons keep their own effects. Nothing here opens a socket: live sessions use a loopback transport, the local
// network is a stand-in host, and the lock manager is a stand-in that records what it was asked.
const assert = require("node:assert/strict"), path = require("node:path"), {pathToFileURL} = require("node:url");

async function open(browser) {
  const context = await browser.newContext({viewport: {width: 1280, height: 860}, reducedMotion: "reduce", acceptDownloads: true});
  await context.route(/^https?:|^wss?:/, route => route.abort());
  const page = await context.newPage(), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("dialog", d => d.accept());
  page.setDefaultTimeout(8000);
  await page.addInitScript(() => Object.defineProperty(navigator, "platform", {value: "MacIntel"}));
  await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
  await page.waitForFunction(() => globalThis.WaffleNavHost && globalThis.WaffleLazy);
  await page.getByRole("button", {name: "Continue to editor", exact: true}).click();
  await page.waitForFunction(() => !document.querySelector("dialog[open]"));
  await page.evaluate(async () => {
    await WaffleLazy.need(["WafflePrefs", "WaffleCollabPresence", "WaffleReviewCommentsUI"]);
    window.testProject = structuredClone(WaffleNavHost.project());
  });
  return {context, page, errors};
}
const act = (page, id) => page.evaluate(async id => { const h = WaffleNavHost, d = WaffleLazy.forAction(id, h.doc()?.kind); if (d) await WaffleLazy.need(d); void h.act(id); }, id);
const focused = page => page.evaluate(() => { const a = document.activeElement; return (a.getAttribute("aria-label") || a.textContent || a.placeholder || a.tagName).trim(); });
const top = page => page.locator("dialog[open]").last();
const closed = async page => page.waitForFunction(() => !document.querySelector("dialog[open]"));

async function collaboration(page) {
  // A stand-in lock manager and saved folder: the locks table lists every document with its one action.
  await page.evaluate(() => {
    const docs = WaffleNavHost.documentRefs(), asked = window.lockCalls = [], L = WaffleCollabLock;
    const M = {docState: id => id === docs[0].id ? {held: true, viewers: [], askers: []} : {owner: {name: "Mia Chen", session: "s1"}, viewers: [], askers: []},
      people: () => [], release: async id => { asked.push("release " + id); return true; }, ask: async id => { asked.push("ask " + id); return true; }};
    window.realLock = L; window.WaffleCollabLock = {...L, manager: () => M};
    window.realFolder = WaffleNavHost.folderProject; WaffleNavHost.folderProject = () => ({grant: "g", temporary: false});
    window.WaffleHost = {collabLocks: true, folderGitGrant: "g"};
  });
  const docs = await page.evaluate(() => WaffleNavHost.documentRefs().map(d => d.id));
  await act(page, "collab-status");
  const d = page.getByRole("dialog", {name: "Collaboration", exact: true});
  await d.waitFor();
  assert.equal(await focused(page), "Your display name", "Collaboration: focus starts in the display name");
  await page.keyboard.type("Fixture reviewer");
  await page.keyboard.press("Enter");
  assert.ok(await d.isVisible(), "Collaboration: Enter in the name keeps the dialog open");
  assert.equal(await page.evaluate(() => WafflePref.get("collab.displayName")), "Fixture reviewer", "Collaboration: the name is saved");
  const rows = d.locator("tbody tr");
  assert.equal(await rows.count(), docs.length, "Collaboration: a row per document");
  assert.equal(await rows.nth(0).locator("button").textContent(), "Release");
  assert.equal(await rows.nth(1).locator("button").textContent(), "Ask to edit");
  // A table row's action is transparent at rest, not gone, so Tab reaches it.
  const shown = () => rows.nth(1).locator(".ui-row-actions").evaluate(n => getComputedStyle(n).opacity);
  assert.equal(await shown(), "0", "Collaboration: a row's action hides at rest");
  await rows.nth(1).focus();
  assert.equal(await shown(), "1", "Collaboration: a focused row shows its action");
  await page.keyboard.press("Enter");
  await closed(page);
  assert.deepEqual(await page.evaluate(() => lockCalls), ["ask " + docs[1]], "Collaboration: Enter on a row runs its own action");
  await act(page, "collab-status");
  await d.waitFor();
  await rows.nth(0).hover();
  await rows.nth(0).getByRole("button", {name: "Release"}).click();
  await closed(page);
  assert.deepEqual(await page.evaluate(() => lockCalls.at(-1)), "release " + docs[0], "Collaboration: Release releases that document");
  await act(page, "collab-status");
  await d.waitFor();
  await page.keyboard.press("Escape");
  await closed(page);
  await page.evaluate(() => { window.WaffleCollabLock = realLock; WaffleNavHost.folderProject = realFolder; delete window.WaffleHost; });
}

async function liveSession(page) {
  await page.evaluate(() => WafflePrefs.set("collab.realtime", false));
  await act(page, "collab-live");
  const d = page.getByRole("dialog", {name: "Live session", exact: true});
  await d.getByRole("button", {name: "Turn on live sessions"}).waitFor();
  assert.equal(await focused(page), "Turn on live sessions", "Live session (off): focus starts on the primary");
  await page.keyboard.press("Escape");
  await closed(page);
  assert.equal(await page.evaluate(() => WafflePref.get("collab.realtime")), false, "Live session (off): Escape turns nothing on");
  await act(page, "collab-live");
  await d.getByRole("button", {name: "Turn on live sessions"}).waitFor();
  await page.keyboard.press("Enter");
  await d.getByRole("button", {name: "Start session"}).waitFor();
  assert.equal(await page.evaluate(() => WafflePref.get("collab.realtime")), true, "Live session (off): the primary turns live sessions on and opens the form");
  assert.equal(await focused(page), "Start session", "Live session: focus starts on Start session");
  const main = () => d.locator('[data-variant="primary"]').allTextContents();
  assert.deepEqual(await main(), ["Start session"], "Live session: the action the person came for is filled, not Close");
  await d.getByRole("textbox", {name: "Your display name"}).press("Enter");
  assert.ok(await d.isVisible(), "Live session: Enter in the name changes nothing");
  await d.getByRole("button", {name: "Join session"}).click();
  const invite = d.getByRole("textbox", {name: /^Invitation/});
  const row = d.locator(".ui-prop-row", {has: page.getByRole("textbox", {name: /^Invitation/})});
  assert.match(await row.locator(".ui-prop-error").textContent(), /Paste the link, text or pairing code/, "Live session: an empty invitation is refused under its field");
  assert.equal(await invite.getAttribute("aria-invalid"), "true");
  assert.equal(await focused(page), "https://collab.example.org/join#…", "Live session: the refused field takes the focus");
  await invite.fill("atrium-reply.z.AAAA");
  assert.match(await row.locator(".ui-prop-help[aria-live]").textContent(), /pairing reply/, "Live session: the field says what was pasted");
  assert.deepEqual(await main(), ["Join session"], "Live session: with an invitation, Join is the main action");
  await page.keyboard.press("Escape");
  await closed(page);
}

async function localNetwork(page) {
  await page.evaluate(() => {
    WafflePrefs.set("collab.lanExplained", false);
    window.lanStarts = 0;
    window.WaffleHost = {lanAvailable: true, lanStart() { lanStarts++; throw Error("The fixture starts no listener."); }};
  });
  const start = async () => {
    await act(page, "collab-live");
    const d = page.getByRole("dialog", {name: "Live session", exact: true});
    await d.getByRole("checkbox", {name: "Visible on this network"}).check();
    await d.getByRole("button", {name: "Start session"}).click();
    const ask = page.getByRole("dialog", {name: "Let Waffle use the local network?", exact: true});
    await ask.waitFor();
    return {d, ask};
  };
  let {d, ask} = await start();
  assert.equal(await focused(page), "Continue", "Local network: focus starts on the primary");
  await page.keyboard.press("Escape");
  await ask.waitFor({state: "detached"});
  assert.ok(await d.isVisible(), "Local network: Escape leaves the Live session open");
  assert.deepEqual(await page.evaluate(() => [WafflePref.get("collab.lanExplained"), lanStarts]), [false, 0], "Local network: Escape cancels; nothing is remembered or started");
  await d.getByRole("button", {name: "Start session"}).click();
  await ask.getByRole("button", {name: "Continue"}).click();
  await d.locator(".ui-dialog-status", {hasText: "The fixture starts no listener."}).waitFor();
  assert.deepEqual(await page.evaluate(() => [WafflePref.get("collab.lanExplained"), lanStarts]), [true, 1], "Local network: Continue remembers the explanation and starts sharing");
  await page.keyboard.press("Escape");
  await closed(page);
  await page.evaluate(() => { delete window.WaffleHost; });
}

// A loopback transport: the shipping join protocol with a stand-in host, and no socket.
async function loopback(page) {
  await page.evaluate(async () => {
    const [T, C] = await WaffleLazy.need(["WaffleCollabTransport", "WaffleCollabCRDT"]);
    const remote = "p" + "H".repeat(22), me = "p" + "G".repeat(22);
    const replica = C.create({replica: remote, project: structuredClone(WaffleNavHost.project())});
    window.realTransport = T;
    window.WaffleCollabTransport = {...T, async connect(options) {
      const receive = (kind, body) => options.onMessage(kind, body, remote, {host: true});
      setTimeout(() => {
        options.onState("open", {peers: 2});
        receive("hello", {name: "Local review host", has: true, vv: replica.vv(), personalUndo: 2, sharedRestore: "host", joinRound: 1});
        receive("snapshot", {to: me, joinRound: WaffleCollabLive.session().joinRound, snap: structuredClone(replica.snapshot())});
        window.restoreMessage = phase => receive("restore", {to: me, id: "local-restore", phase});
      }, 0);
      return {peer: me, room: "dialog-test", state: "open", rtc: true, async send() {}, paths: () => new Map(), close() {}};
    }};
    window.testInvite = T.invitation({relay: "ws://127.0.0.1:1", roomKey: T.newRoomKey(), host: remote, salt: T.newSalt()}).link;
  });
}

async function saveBeforeJoining(page) {
  await loopback(page);
  await page.evaluate(() => {
    const h = WaffleNavHost;
    h.edit(() => { h.project().name += " edited"; }, "Edit project name");
    window.saves = 0; window.realSave = h.saveProject;
    h.saveProject = async () => { saves++; return false; };
  });
  const ask = async () => {
    await act(page, "collab-live");
    const d = page.getByRole("dialog", {name: "Live session", exact: true});
    await d.getByRole("textbox", {name: /^Invitation/}).fill(await page.evaluate(() => testInvite));
    await d.getByRole("button", {name: "Join session"}).click();
    const save = page.getByRole("dialog", {name: /^Save changes to “.+” before joining\?$/});
    await save.waitFor();
    return save;
  };
  let save = await ask();
  assert.equal(await focused(page), "Save and join", "Save before joining: focus starts on the primary");
  await page.keyboard.press("Escape");
  await closed(page);
  assert.deepEqual(await page.evaluate(() => [saves, WaffleCollabLive.active()]), [0, false], "Save before joining: Escape cancels; nothing saves or joins");
  // Don't save joins with the changes unsaved; an edit made after that answer keeps the project.
  const discard = async late => {
    save = await ask();
    assert.deepEqual(await save.getByRole("button").allTextContents(), ["Don’t save", "Cancel", "Save and join"], "Save before joining: the three answers of a save question");
    await page.evaluate(late => {
      const h = WaffleNavHost, T = WaffleCollabTransport;
      window.left = h.project(); window.leftDirty = h.isDirty();
      if (late) window.WaffleCollabTransport = {...T, connect(o) { window.WaffleCollabTransport = T; h.edit(() => { h.project().name += "."; }, "Late edit"); return T.connect(o); }};
    }, late);
    await save.getByRole("button", {name: "Don’t save"}).click();
  };
  await discard(false);
  await page.waitForFunction(() => !!WaffleCollabLive.session()?.r);
  assert.deepEqual(await page.evaluate(() => [leftDirty, WaffleNavHost.project() === left, saves]), [true, false, 0], "Save before joining: Don't save joins, and saves nothing");
  await page.evaluate(() => { document.querySelector("dialog[open]")?.close(); WaffleCollabLive.leave(); const h = WaffleNavHost; h.edit(() => { h.project().name += " again"; }, "Edit project name"); });
  await closed(page);
  await discard(true);
  await page.waitForFunction(() => !WaffleCollabLive.active() && /Kept your current project/.test(document.getElementById("status").textContent));
  assert.deepEqual(await page.evaluate(() => [leftDirty, WaffleNavHost.project() === left, saves]), [true, true, 0], "Save before joining: a change made after Don't save is not lost");
  await closed(page);
  // Another project opened meanwhile: the answer belongs to the one that left, so the question closes and nothing joins.
  save = await ask();
  await page.evaluate(async () => { const h = WaffleNavHost, other = structuredClone(h.project()); other.id = crypto.randomUUID(); window.left = h.project(); await h.replaceProject(other, {force: true}); });
  await save.getByRole("button", {name: "Don’t save"}).click();
  await closed(page);
  assert.equal(await page.evaluate(() => WaffleCollabLive.active()), false, "Save before joining: an answer for a project that left joins nothing");
  await page.evaluate(() => { const h = WaffleNavHost; h.edit(() => { h.project().name += " again"; }, "Edit project name"); h.saveProject = async () => { saves++; return false; }; });
  save = await ask();
  await save.getByRole("button", {name: "Save and join"}).click();
  await save.getByText(/still open, with its changes unsaved/).waitFor();
  assert.equal(await page.evaluate(() => WaffleCollabLive.active()), false, "Save before joining: an unsaved project does not join");
  await page.evaluate(() => { const h = WaffleNavHost; window.realDirty = h.isDirty; h.saveProject = async () => { saves++; h.isDirty = () => false; return true; }; });
  await save.getByRole("button", {name: "Save and join"}).click();
  await page.waitForFunction(() => !!WaffleCollabLive.session()?.r);
  assert.ok(await page.evaluate(() => saves) >= 2, "Save before joining: Save and join saves first");
  // The session's own view follows the join; Escape leaves it, and the session stays.
  const live = page.getByRole("dialog", {name: "Live session", exact: true});
  await live.getByRole("button", {name: "Leave session"}).waitFor();
  await page.keyboard.press("Escape");
  await closed(page);
  assert.equal(await page.evaluate(() => WaffleCollabLive.active()), true, "Live session: closing its view keeps the session");
}

async function sessionDialogs(page) {
  // The session from saveBeforeJoining: People here, then the host's restore hold.
  await page.locator("#collab-faces").getByRole("button", {name: "Local review host", exact: true}).click();
  const people = page.getByRole("dialog", {name: "People here", exact: true});
  await people.getByRole("listitem").filter({hasText: "Local review host"}).waitFor();
  assert.match(await people.getByRole("listitem").filter({hasText: "Local review host"}).locator(".ui-row-detail").textContent(), /^(Viewing .+|Holds an edit lock on .+|No open document reported yet)/, "People here: each row says what the person has open");
  assert.equal(await focused(page), "Close", "People here: focus starts on Close");
  await page.keyboard.press("Enter");
  await closed(page);
  await page.evaluate(() => { WaffleNavHost.canvas().focus(); restoreMessage("check"); });
  const hold = page.getByRole("dialog", {name: "Restoring a shared version", exact: true});
  await hold.waitFor();
  assert.equal(await hold.locator(".ui-progress[data-indeterminate]").count(), 1, "Restore: an indeterminate progress bar");
  assert.equal(await hold.locator("button").count(), 0, "Restore: no footer and no ×");
  await page.keyboard.press("Escape");
  assert.ok(await hold.isVisible(), "Restore: Escape does not end the hold");
  await page.evaluate(() => restoreMessage("cancel"));
  await closed(page);
  await page.evaluate(() => { WaffleCollabLive.leave(); window.WaffleCollabTransport = realTransport; WaffleNavHost.saveProject = realSave; WaffleNavHost.isDirty = realDirty; });
}

async function addComment(page) {
  await page.evaluate(() => WaffleNavHost.replaceProject(structuredClone(testProject), {force: true, dirty: false}));
  const compose = () => page.evaluate(() => WaffleReviewCommentsUI.compose(WaffleNavHost.doc(), [{kind: "point", label: "Point (1, 2)", at: [1, 2]}, {kind: "point", label: "Point (3, 4)", at: [3, 4]}]));
  const threads = () => page.evaluate(() => WaffleReviewComments.threads(WaffleNavHost.project(), {status: "all"}).map(t => [t.anchor.label, t.text]));
  await compose();
  const d = page.getByRole("dialog", {name: "Add comment", exact: true});
  await d.waitFor();
  assert.equal(await focused(page), "Comment", "Add comment: focus starts in the text");
  await d.getByRole("combobox", {name: "Attach to"}).selectOption("1");
  await d.getByRole("combobox", {name: "Attach to"}).press("Enter");
  assert.ok(await d.isVisible(), "Add comment: Enter in Attach to commits nothing");
  await d.getByRole("button", {name: "Comment", exact: true}).click();
  await d.locator(".ui-dialog-status", {hasText: "Write a comment first."}).waitFor();
  assert.deepEqual(await threads(), [], "Add comment: an empty comment is refused");
  await d.getByRole("textbox", {name: "Comment"}).fill("Check the decoupling");
  await page.keyboard.press("Escape");
  await closed(page);
  assert.deepEqual(await threads(), [], "Add comment: Escape cancels");
  await compose();
  await d.getByRole("combobox", {name: "Attach to"}).selectOption("1");
  await d.getByRole("textbox", {name: "Comment"}).fill("Check the decoupling");
  await d.getByRole("button", {name: "Cancel"}).click();
  await closed(page);
  assert.deepEqual(await threads(), [], "Add comment: Cancel adds nothing");
  await compose();
  await d.getByRole("combobox", {name: "Attach to"}).selectOption("1");
  await d.getByRole("textbox", {name: "Comment"}).fill("Check the decoupling");
  await page.keyboard.press("Meta+Enter");
  await closed(page);
  assert.deepEqual(await threads(), [["Point (3, 4)", "Check the decoupling"]], "Add comment: ⌘↩ comments on the chosen target");
}

async function connectivity(page) {
  await page.evaluate(async () => {
    const h = WaffleNavHost;
    await h.selectDocument(h.documentRefs().find(r => r.kind === "pcb").id);
    const doc = h.doc();
    h.edit(() => doc.items.push(
      {id: "gnd-a", kind: "track", layer: "Top", net: "GND", width: .5, points: [[8, 8], [12, 8]]},
      {id: "gnd-b", kind: "track", layer: "Top", net: "GND", width: .5, points: [[30, 8], [34, 8]]}), "Place tracks", null, {documents: [doc.id]});
  });
  await act(page, "connectivity");
  const d = page.getByRole("dialog", {name: /^Board connectivity · /});
  await d.waitFor();
  assert.equal(await focused(page), "Filter nets or terminals", "Board connectivity: focus starts in the filter");
  await page.keyboard.press("Enter");
  assert.ok(await d.isVisible(), "Board connectivity: Enter in the filter commits nothing");
  assert.match(await d.locator(".ui-dialog-status").textContent(), /1 unrouted connection/, "Board connectivity: the counts are the footer's status");
  // The unrouted filter is the canvas's own setting: it changes at once and the next opening shows it.
  const box = d.getByRole("checkbox", {name: "Show unrouted connections"}), before = await box.isChecked();
  await box.click();
  await page.keyboard.press("Escape");
  await closed(page);
  await act(page, "connectivity");
  await d.waitFor();
  assert.equal(await box.isChecked(), !before, "Board connectivity: the filter changes the canvas's setting");
  await box.click();
  const row = d.getByRole("option").first();
  // A row's actions hide at rest (and so from the accessibility tree) until the row is hovered or focused.
  const [first, second] = [row.locator("button").first(), row.locator("button").last()];
  assert.equal(await first.textContent(), "First");
  assert.equal(await second.textContent(), "Second");
  // The list is one tab stop after the filter (K.list): Tab reaches the first row, a pointer press on a row runs
  // nothing, and Enter on the focused row runs First.
  await d.getByRole("searchbox", {name: "Filter nets or terminals"}).focus();
  await page.keyboard.press("Tab");
  assert.equal(await row.evaluate(r => r === document.activeElement), true, "Board connectivity: Tab from the filter reaches the first row");
  assert.equal(await d.getByRole("option").evaluateAll(rows => rows.filter(r => r.tabIndex === 0).length), 1, "Board connectivity: the list is one tab stop");
  await row.click({position: {x: 4, y: 4}});
  assert.ok(await d.isVisible(), "Board connectivity: a press on a row runs nothing");
  await row.focus();
  await page.keyboard.press("Enter");
  await closed(page);
  const selected = () => page.evaluate(() => WaffleNavHost.selection());
  const afterFirst = await selected();
  await act(page, "connectivity");
  await d.waitFor();
  await d.getByRole("option").first().hover();
  await d.getByRole("option").first().locator("button", {hasText: "Second"}).click();
  await closed(page);
  assert.notDeepEqual(await selected(), afterFirst, "Board connectivity: Second locates the other end than First (Enter on the row)");
  await act(page, "connectivity");
  await d.waitFor();
  await page.keyboard.press("Escape");
  await closed(page);
}

async function exportDesign(page) {
  await act(page, "export");
  const d = page.getByRole("dialog", {name: "Export design", exact: true});
  await d.waitFor();
  assert.equal(await focused(page), "Format", "Export design: focus starts on the format");
  const write = d.getByRole("button", {name: "Export", exact: true});
  // Select all ticks every document (and bundles them as a KiCad project); Only current goes back to one.
  const ticked = () => d.getByRole("group", {name: "Documents to export"}).getByRole("checkbox", {checked: true}).count();
  assert.equal(await ticked(), 1, "Export design: the current document is ticked");
  const ready = () => page.waitForFunction(() => [...document.querySelectorAll("dialog[open] button")].some(b => b.textContent === "Export" && !b.disabled), null, {timeout: 30000});
  const box = async () => { await ready(); const {y, height} = await d.boundingBox(); return [y, height]; }, before = await box();
  await d.getByRole("button", {name: "Select all"}).click();
  assert.equal(await ticked(), await d.getByRole("group", {name: "Documents to export"}).getByRole("checkbox").count(), "Export design: Select all ticks every document");
  assert.match(await d.getByText(/^\d+ of \d+$/).textContent(), /^(\d+) of \1$/, "Export design: the count says all");
  assert.equal(await d.getByRole("combobox", {name: "Format"}).inputValue(), "kicad-project", "Export design: several documents export as a KiCad project");
  assert.deepEqual(await box(), before, "Export design: the window keeps its size as the format and its notes change");
  await d.getByRole("button", {name: "Only current"}).click();
  assert.equal(await ticked(), 1, "Export design: Only current ticks one again");
  await ready();
  let downloads = 0;
  const count = () => { downloads++; };
  page.on("download", count);
  await d.getByRole("button", {name: "Cancel"}).click();
  await closed(page);
  await page.waitForTimeout(200);
  assert.equal(downloads, 0, "Export design: Cancel writes nothing");
  await act(page, "export");
  await page.waitForFunction(() => [...document.querySelectorAll("dialog[open] button")].some(b => b.textContent === "Export" && !b.disabled), null, {timeout: 30000});
  assert.match(await d.locator(".ui-dialog-status").textContent(), /footprints? · /, "Export design: the summary is the footer's status");
  const downloaded = page.waitForEvent("download");
  await d.getByRole("combobox", {name: "Format"}).press("Enter");
  assert.match((await downloaded).suggestedFilename(), /\.kicad_pcb$/, "Export design: Enter in the format exports, as before");
  await closed(page);
  page.off("download", count);
  assert.equal(await write.count(), 0);
}

async function changeTable(page) {
  await act(page, "compare");
  const d = page.getByRole("dialog", {name: "Change table", exact: true});
  await d.waitFor();
  assert.equal(await focused(page), "Choose project ZIP…", "Change table: focus starts on the first source");
  assert.equal(await d.getByRole("searchbox", {name: "Find revision changes"}).isDisabled(), true, "Change table: the toolbar waits for a comparison");
  await d.getByText("No saved project to compare").waitFor();
  assert.equal(await d.locator(".ui-empty").getByRole("button", {name: "Choose project ZIP…"}).count(), 1, "Change table: the empty state's own action, as drawn");
  assert.equal(await d.locator(".ui-split-foot button").allTextContents().then(t => t.join("|")), "Close", "Change table: before a comparison the footer holds only Close");
  await page.keyboard.press("Escape");
  await closed(page);
}

async function composerAndPanel(page) {
  await page.evaluate(async () => { const h = WaffleNavHost; await h.selectDocument(h.documentRefs().find(r => r.kind === "schematic").id); });
  const threads = () => page.evaluate(() => WaffleReviewComments.threads(WaffleNavHost.project(), {status: "all"}).length);
  const before = await threads();
  const drag = async () => {
    const box = await page.locator("#canvas").boundingBox(), x = box.x + box.width * .4, y = box.y + box.height * .4;
    await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + 72, y + 48, {steps: 4}); await page.mouse.up();
    const c = page.locator(".ann-composer[role=dialog]:visible");
    await c.waitFor();
    return c;
  };
  await act(page, "comment-mode");
  await page.waitForFunction(() => globalThis.WaffleReviewAnnotate?.isOn());
  let c = await drag();
  assert.equal(await c.getByRole("button", {name: "Comment", exact: true}).isDisabled(), true, "Comment popover: Comment waits for text");
  await c.getByRole("textbox", {name: "Comment"}).fill("A note");
  await c.getByRole("button", {name: /^Close Comment · /}).click();
  await c.waitFor({state: "hidden"});
  assert.equal(await threads(), before, "Comment popover: the × posts nothing");
  c = await drag();
  await c.getByRole("textbox", {name: "Comment"}).fill("A note");
  await page.keyboard.press("Meta+Enter");
  await c.waitFor({state: "hidden"});
  assert.equal(await threads(), before + 1, "Comment popover: ⌘↩ posts");
  c = await drag();
  await c.getByRole("textbox", {name: "Comment"}).fill("Another note");
  await c.getByRole("button", {name: "Comment", exact: true}).click();
  await c.waitFor({state: "hidden"});
  assert.equal(await threads(), before + 2, "Comment popover: the Comment button posts");
  await page.evaluate(() => WaffleReviewAnnotate.exit());
  // Comments panel: the ⋯ menu holds the canvas pins, an immediate setting.
  await page.evaluate(() => WaffleReviewCommentsUI.toggle(true));
  const panel = page.locator('[data-dock="comments"]');
  await panel.getByRole("button", {name: "More comment options"}).click();
  const pins = page.getByRole("menuitemcheckbox", {name: /Show pins on the canvas/});
  assert.equal(await pins.getAttribute("aria-checked"), "true");
  await pins.click();
  assert.equal(await page.evaluate(() => WaffleReviewCommentsUI.visible()), false, "Comments: the ⋯ menu hides the pins");
  const open = await page.evaluate(() => WaffleReviewComments.threads(WaffleNavHost.project(), {status: "open"}).length);
  assert.equal(await panel.locator(".ui-dock-foot").textContent(), open + " open", "Comments: the open count is the panel's foot line");
}

async function preferences(page) {
  await page.evaluate(() => WafflePrefs.open("collaboration"));
  const group = page.getByRole("region", {name: /^Real-time co-editing/}).or(page.locator("section", {has: page.getByRole("heading", {name: /^Real-time co-editing/})}));
  await group.first().waitFor();
  assert.match(await group.first().locator(".ui-badge").textContent(), /^Prototype$/, "Preferences: the prototype state is a badge");
  const prefs = page.locator("dialog[open]");
  await prefs.getByRole("textbox", {name: "Relay server"}).fill("");
  await prefs.getByRole("button", {name: "Test connection"}).click();
  await prefs.getByText("Enter the relay server's address first.").waitFor();
  await page.keyboard.press("Escape");
}

module.exports = async function collabReviewDialogs(browser) {
  const {context, page, errors} = await open(browser);
  try {
    for (const step of [collaboration, liveSession, localNetwork, saveBeforeJoining, sessionDialogs, addComment, connectivity, exportDesign, changeTable, composerAndPanel, preferences]) {
      try { await step(page); } catch (error) { error.message = step.name + ": " + error.message; throw error; }
    }
    assert.deepEqual(errors, []);
    console.log("PASS collaboration and review dialogs: focus, Enter and Escape as before; main actions, required fields and distinct buttons");
  } finally { await context.close(); }
};
if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})})
    .then(async browser => { try { await module.exports(browser); } finally { await browser.close(); } })
    .catch(error => { console.error(error); process.exit(1); });
}
