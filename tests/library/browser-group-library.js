"use strict";
const assert = require("node:assert/strict"), path = require("node:path"), {pathToFileURL} = require("node:url");
const {windowPanel} = require("../support/window-panels.cjs");

async function openDemo(page, url) {
  await page.goto(url);
  const welcome = page.locator("dialog.sp-dialog[open]");
  await welcome.locator("[data-start-action=demo]").click();
  await welcome.waitFor({state: "hidden"});
  await page.waitForFunction(() => globalThis.WaffleNavHost?.project()?.name === "Sensor interface");
}

async function restartIdentity(browser, url) {
  const fs = require("node:fs"), os = require("node:os");
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), "waffle-member-"));
  const program = process.argv.indexOf("--executable");
  const options = program >= 0 ? {executablePath: process.argv[program + 1]} :
    process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"};
  let context;
  try {
    const reopen = async () => {
      context = await browser.browserType().launchPersistentContext(profile, {headless: true, ...options});
      const page = await context.newPage();
      await page.goto(url);
      await page.evaluate(() => WaffleLazy.need("WaffleGroupLibraryUI").then(() => true));
      return page;
    };
    const first = await reopen();
    const persisted = await first.evaluate(async () => {
      // Upgrade an actual version-one database, including one installed and one pending unsigned part.
      const legacy = {id: "legacy-group", name: "Earlier library"}, store = WaffleLibraryStore;
      const installed = [], records = [];
      for (const [id, name] of [["old-a", "Earlier fixture"], ["old-b", "Pending fixture"]]) {
        const def = {id, name, rev: 1, state: "draft", symbol: {pins: [], shapes: []}};
        const event = {group: legacy.id, kind: "revision", component: id, parents: [], rev: 1,
          author: {id: "old-member", name: "Earlier reviewer"}, at: "2024-01-01T00:00:00.000Z",
          note: "Original proposal", hash: store.contentHash(def), def};
        event.key = store.sha256(store.canonical(event)); records.push(event);
      }
      installed.push([records[0].component, records[0].key]);
      await new Promise((resolve, reject) => {
        const open = indexedDB.open("atrium-group-libraries", 1);
        open.onupgradeneeded = () => {
          const db = open.result;
          db.createObjectStore("groups", {keyPath: "id"}).add({...legacy, generation: 1, heads: installed, dismissed: []});
          const rows = db.createObjectStore("records", {keyPath: ["group", "key"]});
          rows.createIndex("group", "group");
          records.forEach((event, ordinal) => rows.add({group: legacy.id, key: event.key, ordinal, event}));
        };
        open.onsuccess = () => { open.result.close(); resolve(); }; open.onerror = () => reject(open.error);
      });
      const upgraded = await WaffleGroupLocal.open(legacy.id);
      if (upgraded.library().defs[0]?.name !== "Earlier fixture" || upgraded.pending().length !== 1 ||
          upgraded.identityStatus(upgraded.pending()[0]).status !== "unsigned") throw Error("The old library did not survive its storage upgrade.");
      const author = await WaffleGroupLocal.member("Bench reviewer"), info = {id: "group-restart", name: "Bench library"};
      const other = {...await WaffleGroupLibrary.newSigningKey(), name: "Remote contributor"};
      const peer = WaffleGroupLibrary.create(info);
      const remote = await peer.propose({id: "remote", name: "Peer fixture", symbol: {pins: [], shapes: []}}, {author: other, note: "Remote proposal"});
      const naming = await WaffleGroupLocal.edit(info, async g => {
        await g.receive([remote]);
        await g.decide({...g.preview(remote.key), confirmedIdentities: true}, "approved", author);
        const revision = await g.propose({id: "part", name: "Fixture", symbol: {pins: [], shapes: []}}, {author, note: "First revision"});
        await g.decide(g.preview(revision.key), "approved", author);
        const conventions = await g.proposeConventions({stems: {rail: ["BENCH_RAIL"]}}, {author, note: "Bench naming"});
        await g.decide(g.preview(conventions.key), "approved", author);
        return conventions.key;
      });
      return {id: author.id, remote: remote.key, peer: other.id, naming};
    });
    await context.close(); context = null;
    const next = await reopen();
    const result = await next.evaluate(async ({remote}) => {
      const author = await WaffleGroupLocal.member("Bench reviewer");
      await WaffleGroupLocal.restore();
      const approvedNaming = WaffleGroupLocal.libraries().find(l => l.id === "group-restart")?.naming?.key;
      const g = await WaffleGroupLocal.open("group-restart");
      const old = g.events.get(g.heads.get("part"));
      const r = await WaffleGroupLocal.edit(g.info, copy => copy.propose({...old.def, value: "2"}, {parents: [old.key], author, note: "After restart"}));
      const read = await WaffleGroupLibrary.readArchive(WaffleGroupLibrary.archive(WaffleGroupLocal.current(g.info.id)));
      const forwarded = read.events.get(remote);
      return [author.id, g.identityStatus(old).status, read.events.get(r.key).author.id, author.privateKey.extractable,
        g.identityStatus(forwarded).status, forwarded.author.id, approvedNaming];
    }, persisted);
    assert.deepEqual(result, [persisted.id, "known", persisted.id, false, "known", persisted.peer, persisted.naming]);
    const local = await next.evaluate(async () => {
      const saved = Object.getOwnPropertyDescriptor(globalThis, "crypto");
      const rng = crypto.getRandomValues.bind(crypto);
      Object.defineProperty(globalThis, "crypto", {value: {getRandomValues: rng}, configurable: true});
      try {
        const author = await WaffleGroupLocal.member("Local reviewer"), info = {id: "offline", name: "Local fixtures"};
        await WaffleGroupLocal.edit(info, async g => {
          const rev = await g.propose({id: "offline-part", name: "Bench part", symbol: {pins: [], shapes: []}}, {author, note: "Local component"});
          await g.decide(g.preview(rev.key), "approved", author);
        });
        const g = await WaffleGroupLocal.open("offline");
        return [author.localOnly, g.library().defs.length, g.events.size, WaffleGroupLibrary.archive(g).events.length, WaffleGroupLibrary.gitFiles(g).length];
      } finally { Object.defineProperty(globalThis, "crypto", saved); }
    });
    assert.deepEqual(local, [true, 1, 2, 0, 1]);
  } finally {
    if (context) await context.close();
    fs.rmSync(profile, {recursive: true, force: true});
  }
}

async function namingConventions(browser, url, {theme, capture}) {
  const options = {viewport: {width: 1440, height: 1000}, reducedMotion: "reduce"};
  const sourceContext = await browser.newContext(options), recipientContext = await browser.newContext(options);
  const open = async (context, name) => {
    const page = await context.newPage();
    await openDemo(page, url);
    await page.evaluate(async ({name, theme}) => {
      const h = WaffleNavHost, p = WaffleParts.example();
      p.name = name;
      WaffleTheme.setPreset(theme);
      await h.replaceProject(p, {force: true, dirty: false});
      h.act("signals-panel");
    }, {name, theme});
    await page.locator(".panel-signals:visible").getByRole("tab", {name: "Naming", exact: true}).click();
    return page;
  };
  const dialog = page => page.getByRole("dialog", {name: "Group library", exact: true});
  const openGroup = page => page.getByRole("button", {name: "Open group library…", exact: true}).click();
  const propose = page => page.getByRole("dialog", {name: /^Review proposal · Naming conventions$/});
  try {
    const source = await open(sourceContext, "Conventions source");
    await source.getByRole("textbox", {name: "Also rails: Add"}).fill("BENCH_AUX");
    await source.getByRole("textbox", {name: "Also rails: Add"}).press("Enter");
    await openGroup(source);
    await createGroup(dialog(source), "Bench team");
    await dialog(source).getByLabel("Display name").fill("Fixture author");
    await dialog(source).getByRole("button", {name: "Propose naming conventions…"}).click();
    const draft = source.getByRole("dialog", {name: "Propose naming conventions"});
    await draft.getByText("BENCH_AUX", {exact: true}).waitFor();
    await draft.getByRole("button", {name: "Submit proposal"}).click();
    await openReview(dialog(source));
    await propose(source).getByRole("button", {name: "Approve for my library"}).click();
    await propose(source).waitFor({state: "hidden"});
    const bundle = await source.evaluate(async () => {
      const lib = WaffleGroupLocal.libraries().find(l => l.name === "Bench team");
      const group = await WaffleGroupLocal.open(lib.id);
      return JSON.stringify(WaffleGroupLibrary.archive(group));
    });

    const recipient = await open(recipientContext, "Another design");
    const field = recipient.getByRole("textbox", {name: "Try a name", exact: true});
    const toggle = recipient.getByRole("checkbox", {name: "Use group conventions", exact: true});
    await field.fill("BENCH_AUX");
    await recipient.getByText(/No known meaning/).waitFor();
    assert.equal(await toggle.isChecked(), false);
    await openGroup(recipient);
    await recipient.evaluate(() => { window.showOpenFilePicker = undefined; });
    const [picker] = await Promise.all([
      recipient.waitForEvent("filechooser"),
      dialog(recipient).getByRole("button", {name: "Import bundle…"}).click()
    ]);
    await picker.setFiles({name: "bench.atrgroup", mimeType: "application/json", buffer: Buffer.from(bundle)});
    await dialog(recipient).getByLabel("Display name").fill("Fixture reviewer");
    await openReview(dialog(recipient));
    await propose(recipient).getByText("BENCH_AUX", {exact: true}).waitFor();
    const approval = propose(recipient).getByRole("button", {name: "Approve for my library"});
    assert.equal(await approval.isEnabled(), false, "the imported author still needs identity review");
    await propose(recipient).getByRole("checkbox", {name: /checked the signing key/}).check();
    await approval.click();
    await propose(recipient).waitFor({state: "hidden"});
    // The focus comes back a frame after the review closes; until then Escape goes to the closed dialog.
    await dialog(recipient).and(recipient.locator(":focus-within")).waitFor();
    await recipient.keyboard.press("Escape");
    await dialog(recipient).waitFor({state: "hidden"});
    assert.equal(await toggle.isChecked(), false, "approval does not opt the project in");
    await recipient.waitForFunction(() => document.activeElement?.classList.contains("nm-group-open"));
    await toggle.check();
    await recipient.getByText(/A rail \(no voltage in the name\)/).waitFor();
    assert.equal(await toggle.isChecked(), true);
    if (capture) await capture(recipient, "naming");
    await recipient.evaluate(() => {
      const h = WaffleNavHost;
      h.selectDocument(h.project().documents.find(d => d.kind === "schematic").id);
    });
    await recipient.getByText(/A rail \(no voltage in the name\)/).waitFor();
    assert.equal(await toggle.isChecked(), true, "the schematic shares the project's explicit setting");
    await recipient.evaluate(() => WaffleNavHost.act("undo"));
    await recipient.getByText(/No known meaning/).waitFor();
    assert.equal(await toggle.isChecked(), false);
  } finally { await sourceContext.close(); await recipientContext.close(); }
}

// The first proposal's Review…: a row's actions show on hover, focus and selection (the library row rule).
async function openReview(dialog) {
  const row = dialog.getByRole("list", {name: "Proposals"}).getByRole("listitem").first();
  await row.hover();
  await row.getByRole("button", {name: "Review…", exact: true}).click();
}
// A new group library: the Local copy head's + adds a row, named in place.
async function createGroup(dialog, name) {
  await dialog.getByRole("button", {name: "New group library", exact: true}).click();
  const field = dialog.getByRole("textbox", {name: "Group library name", exact: true});
  await field.fill(name);
  await field.press("Enter");
  await dialog.getByRole("option", {name, exact: true}).waitFor();
  // The new library is chosen and keeps the focus, inside the dialog.
  await dialog.page().waitForFunction(name => document.activeElement?.matches('dialog[open] [role="option"][aria-selected="true"]') &&
    document.activeElement.textContent === name, name);
}

module.exports = async function groupLibrary(browser, {theme = "light", capture} = {}) {
  const context = await browser.newContext(), page = await context.newPage(), errors = [];
  page.on("pageerror", e => errors.push(e.message)); page.setDefaultTimeout(6000);
  const url = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;
  try {
    await openDemo(page, url);
    await page.evaluate(theme => {
      const H = WaffleNavHost;
      WaffleTheme.setPreset(theme);
      const def = H.project().library.find(d => d.id === "std-opamp");
      if (!def) throw new Error("The Demo needs a component with both a symbol and a footprint.");
      H.edit(() => H.project().library.push(Waffle.clone({id: "group-probe", name: "Group fixture",
        prefix: def.prefix, symbol: def.symbol, footprint: def.footprint})));
    }, theme);
    const panel = page.locator(".panel-library:visible"), source = panel.getByRole("combobox", {name: "Library source"});
    const openPanel = async () => {
      if (!await panel.isVisible()) await windowPanel(page, "library");
      await source.waitFor();
    };
    // Group library… is in the source bar's "Add library" menu; a closed dialog returns focus to that button.
    const addLibrary = panel.getByRole("button", {name: "Add library", exact: true});
    const openGroup = async () => {
      await addLibrary.click();
      await page.getByRole("menuitem", {name: "Group library…", exact: true}).click();
    };
    const waitForSourceFocus = () => page.waitForFunction(() => document.activeElement?.matches('.panel-library .lib-source-bar [aria-label="Add library"]'));
    await openPanel();
    assert.equal(await page.evaluate(() => !!globalThis.WaffleGroupLibrary), false, "the library is cold until opened");
    await source.focus();
    await openGroup();
    const dialog = page.getByRole("dialog", {name: "Group library", exact: true});
    await createGroup(dialog, "Portable fixtures");
    // Main's Group library select took the arrow keys. The list is one tab stop (the chosen row, after the +):
    // ArrowUp moves the focus to the other library and Space picks it.
    await createGroup(dialog, "Second fixtures");
    const focused = () => page.evaluate(() => ({name: document.activeElement?.textContent, selected: document.activeElement?.getAttribute("aria-selected")}));
    await dialog.getByRole("button", {name: "New group library", exact: true}).focus();
    await page.keyboard.press("Tab");
    assert.deepEqual(await focused(), {name: "Second fixtures", selected: "true"}, "Tab from + reaches the chosen library");
    await page.keyboard.press("ArrowUp");
    assert.deepEqual(await focused(), {name: "Portable fixtures", selected: "false"}, "ArrowUp moves the focus");
    await page.keyboard.press("Space");
    await page.waitForFunction(() => document.activeElement?.textContent === "Portable fixtures" && document.activeElement.getAttribute("aria-selected") === "true");
    await page.keyboard.press("Tab");
    assert.equal(await page.evaluate(() => document.activeElement?.getAttribute("aria-label")), "Display name", "the list is one tab stop");
    await dialog.getByLabel("Display name").fill("Test contributor");
    await dialog.getByRole("button", {name: "Propose revision…"}).click();
    const draft = page.getByRole("dialog", {name: "Propose a component revision"});
    await draft.getByLabel("Project component").selectOption("add:group-probe");
    // The component can change while a previous group write still holds the queue.
    await page.evaluate(() => {
      const group = WaffleGroupLocal.libraries()[0];
      const wait = new Promise(resolve => { window.resumeGroup = resolve; });
      WaffleGroupLocal.edit(group, () => wait);
    });
    await draft.getByRole("button", {name: "Submit proposal"}).click();
    await page.evaluate(() => {
      const H = WaffleNavHost;
      H.edit(() => { H.project().library.find(d => d.id === "group-probe").value = "Changed"; });
      resumeGroup();
    });
    await draft.getByText(/project component changed/).waitFor();
    await draft.getByRole("button", {name: "Cancel"}).click();
    await dialog.getByRole("button", {name: "Propose revision…"}).click();
    await draft.getByLabel("Project component").selectOption("add:group-probe");
    await draft.getByLabel("Lifecycle after approval").selectOption("released");
    await draft.getByLabel("Change summary").fill("Propose fixture symbol and footprint");
    await draft.getByRole("button", {name: "Submit proposal"}).click();
    await draft.waitFor({state: "hidden"});
    const reviewRow = dialog.getByRole("list", {name: "Proposals"}).getByRole("listitem").filter({hasText: "Propose fixture symbol and footprint"});
    await reviewRow.hover();
    await reviewRow.getByRole("button", {name: "Review…", exact: true}).click();
    const review = page.getByRole("dialog", {name: /Review proposal/});
    await review.getByRole("img", {name: "Symbol: old and new", exact: true}).waitFor();
    await review.getByRole("img", {name: "Footprint: old and new pads", exact: true}).waitFor();
    assert.equal(await page.evaluate(() => WaffleGroupLocal.libraries()[0].defs.length), 0);
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(() => WaffleGroupLocal.libraries()[0].defs.length), 0, "Esc preserves the pending proposal");
    await reviewRow.hover();
    await reviewRow.getByRole("button", {name: "Review…", exact: true}).click();
    await review.getByRole("button", {name: "Approve for my library"}).click(); await review.waitFor({state: "hidden"});
    await dialog.getByText(/Approved by Test contributor/).waitFor();
    // A directory-handle stand-in exercises the normal Save button without opening a native picker.
    // The Git suite writes these same records into an actual temporary checkout.
    await page.evaluate(() => {
      const files = new Map(); window.groupGitFixture = files;
      const folder = prefix => ({
        getDirectoryHandle(name) { return folder(prefix + name + "/"); },
        getFileHandle(name, options) {
          const path = prefix + name;
          if (!files.has(path) && !options?.create) throw new DOMException("Missing", "NotFoundError");
          return {getFile: () => ({text: () => files.get(path)}),
            createWritable: () => ({write(data) { files.set(path, data); }, close() {}})};
        }
      });
      window.showDirectoryPicker = async () => folder("");
    });
    await dialog.getByRole("button", {name: "Git", exact: true}).click();
    await dialog.getByRole("menuitem", {name: "Save to Git checkout…"}).click();
    await dialog.getByText("Git files saved in the selected checkout.").waitFor();
    const files = await page.evaluate(() => [...window.groupGitFixture.keys()]);
    assert.equal(files.filter(path => /\/records\/[0-9a-f]{64}\.json$/.test(path)).length, 2);
    const room = dialog.locator("details").filter({hasText: "Library-only session"});
    await room.locator("summary").click();
    await room.getByRole("button", {name: "Start library session"}).click();
    await page.waitForFunction(() => document.querySelector('textarea[aria-label="Group library invitation"]')?.value.startsWith("Waffle group library"));
    assert.equal(await page.evaluate(() => !!globalThis.WaffleCollabLive?.active()), false, "the design is never shared in a library-only room");
    await room.getByRole("button", {name: "Leave library session"}).click();
    const groupId = await page.evaluate(() => WaffleGroupLocal.libraries().find(l => l.name === "Portable fixtures").id);
    assert.equal(await dialog.getByRole("option", {selected: true}).textContent(), "Portable fixtures", "the new group library is the chosen one");
    await page.keyboard.press("Escape");
    await dialog.waitFor({state: "hidden"});
    assert.equal(await source.inputValue(), "project", "Escape leaves the selected source unchanged");
    await waitForSourceFocus();
    await openGroup();
    await dialog.getByText(/Approved by Test contributor/).waitFor();
    const done = dialog.getByRole("button", {name: "Close", exact: true});
    // Capture the source during the trusted Close click. Both sources contain
    // the same row ID, so testing after the modal's close event can miss the race.
    await done.evaluate(button => button.addEventListener("click", event => {
      globalThis.groupSourceOnDone = {trusted: event.isTrusted, source: document.querySelector(".panel-library .lib-source").value};
    }, {once: true}));
    await done.click();
    assert.deepEqual(await page.evaluate(() => globalThis.groupSourceOnDone), {trusted: true, source: groupId});
    await dialog.waitFor({state: "hidden"});
    await waitForSourceFocus();
    const row = panel.locator('.lib-row[data-def="group-probe"]');
    // ArrowDown from the search reaches the first tree row (a category heading), then the component.
    await panel.getByRole("searchbox", {name: "Search the library"}).press("ArrowDown");
    for (let i = 0; i < 4 && !await row.evaluate(node => document.activeElement === node); i++) await page.keyboard.press("ArrowDown");
    assert.equal(await row.getAttribute("aria-selected"), "true");
    assert.equal(await row.evaluate(node => document.activeElement === node), true);
    // Both placements are offered: Place (this document's kind) and the other in the component's menu.
    const detail = panel.locator(".lib-detail");
    assert.equal(await detail.getByRole("button", {name: "Place", exact: true}).isEnabled(), true);
    const more = detail.getByRole("button", {name: "More component actions", exact: true});
    await more.click();
    assert.equal(await page.getByRole("menuitem", {name: /^Place (footprint on board|symbol on sheet)$/}).isEnabled(), true);
    await more.click();
    const state = () => page.evaluate(id => {
      const h = WaffleNavHost, library = WaffleGroupLocal.libraries().find(l => l.id === id);
      const original = h.project().library.find(d => d.id === "group-probe");
      const copies = h.project().library.filter(d => d.libraryRef?.library === id && d.libraryRef.id === "group-probe");
      const approved = library.defs.find(d => d.id === "group-probe");
      return {original, copies, approved, head: library.revisionKeys.get("group-probe"),
        steps: h.undoSteps().history.length};
    }, groupId);
    const before = await state();
    assert.deepEqual(before.copies, []);
    assert.ok(before.approved.symbol.pins.length && before.approved.footprint.pads.length);
    assert.deepEqual(before.approved.symbol, before.original.symbol);
    assert.deepEqual(before.approved.footprint, before.original.footprint);
    await panel.getByRole("button", {name: "Add to project", exact: true}).press("Enter");
    const status = page.locator('#status[role="status"]');
    await status.filter({hasText: "Group fixture added to the project from Portable fixtures"}).waitFor();
    assert.equal(await status.getAttribute("aria-live"), "polite");
    const after = await state();
    assert.equal(after.steps, before.steps + 1, "copy is one project edit");
    assert.deepEqual(after.original, before.original);
    assert.deepEqual(after.approved, before.approved);
    assert.equal(after.head, before.head);
    assert.equal(after.copies.length, 1);
    const [copy] = after.copies, sourceInfo = {ref: copy.libraryRef};
    assert.match(copy.id, /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(copy.state, "released");
    assert.equal(sourceInfo.ref.library, groupId);
    assert.equal(sourceInfo.ref.id, "group-probe");
    assert.equal(sourceInfo.ref.groupRevision, before.head);
    assert.match(sourceInfo.ref.groupRevision, /^[0-9a-f]{64}$/);
    assert.match(sourceInfo.ref.symbol.hash, /^[0-9a-f]{16}$/);
    assert.match(sourceInfo.ref.footprint.hash, /^[0-9a-f]{16}$/);
    assert.deepEqual(copy.symbol, before.approved.symbol);
    assert.deepEqual(copy.footprint, before.approved.footprint);

    const editMenu = page.locator('details[data-menu="edit"]');
    await editMenu.locator("summary").click();
    await editMenu.getByRole("menuitem", {name: /^Undo\b/}).click();
    assert.deepEqual(await state(), before, "Undo removes only the copy, leaving the signed group intact");
    await editMenu.locator("summary").click();
    await editMenu.getByRole("menuitem", {name: /^Redo\b/}).click();
    assert.deepEqual(await state(), after, "Redo restores the exact copy and its provenance");

    // Two independently opened windows submit competing revisions. IDB serializes the two
    // writers even if both had the same cached generation, and both histories survive restart.
    const other = await context.newPage(); await other.goto(url);
    const prepare = async page => page.evaluate(async id => {
      await WaffleLazy.need("WaffleGroupLibraryUI"); await WaffleGroupLocal.open(id);
    }, sourceInfo.ref.library);
    await prepare(other);
    const edit = (target, name) => target.evaluate(async ({id, name}) => {
      const author = await WaffleGroupLocal.member(name);
      const group = WaffleGroupLocal.current(id), base = group.events.get(group.heads.get("group-probe"));
      await WaffleGroupLocal.edit(group.info, g => g.propose({...base.def, value: name}, {
        parents: [base.key], author, note: "Value " + name}));
    }, {id: sourceInfo.ref.library, name});
    const memberId = target => target.evaluate(async () => {
      const key = await WaffleGroupLocal.member("Fixture");
      if (key.privateKey.extractable) throw Error("The signing key can be exported.");
      return key.id;
    });
    const originalKey = await memberId(page);
    assert.equal(await memberId(other), originalKey, "both windows use the persistent key");
    await Promise.all([edit(page, "Left"), edit(other, "Right")]);
    await page.waitForFunction(id => WaffleGroupLocal.current(id)?.pending().length === 2, sourceInfo.ref.library);
    const snapshot = await page.evaluate(() => WaffleAutosave.flush());
    assert.equal(snapshot?.dirty, true);
    await page.reload();
    const recovery = page.getByRole("dialog", {name: "Recover unsaved work?", exact: true});
    await recovery.getByRole("button", {name: "Restore", exact: true}).click();
    await recovery.waitFor({state: "hidden"});
    const restored = await page.evaluate(id => WaffleNavHost.project().library.find(d => d.id === id), copy.id);
    assert.equal(restored?.id, copy.id, "recovery preserves the project copy's identity");
    assert.equal(restored.state, copy.state);
    assert.deepEqual(restored.libraryRef, copy.libraryRef, "recovery preserves the approved source for both sides");
    assert.deepEqual(restored.symbol.pins.map(pin => pin.number), copy.symbol.pins.map(pin => pin.number));
    assert.deepEqual(restored.footprint.pads.map(pad => pad.number), copy.footprint.pads.map(pad => pad.number));
    await page.evaluate(() => {
      const h = WaffleNavHost;
      h.selectDocument(h.project().documents.find(d => d.kind === "schematic").id);
    });
    await openPanel();
    await page.waitForFunction(id => !!document.querySelector('.lib-source option[value="' + id + '"]'), sourceInfo.ref.library);
    await openGroup();
    // Two group libraries exist: pick the one the project's copy came from.
    await dialog.getByRole("option", {name: "Portable fixtures", exact: true}).click();
    await dialog.getByRole("list", {name: "Proposals"}).getByRole("listitem").nth(1).waitFor();
    assert.equal(await page.evaluate(id => WaffleGroupLocal.current(id).pending().length, sourceInfo.ref.library), 2);
    await openReview(dialog);
    const merge = page.getByRole("dialog", {name: /Merge review/}), approve = merge.getByRole("button", {name: "Approve merge"});
    assert.equal(await memberId(page), originalKey, "reload preserves the signing key");
    assert.equal(await approve.isEnabled(), false); await merge.getByRole("radio").first().check();
    assert.equal(await approve.isEnabled(), false, "a changed display name needs explicit identity review");
    await merge.getByRole("checkbox", {name: /signing key/}).check();
    await approve.click(); await merge.waitFor({state: "hidden"});
    const heads = await page.evaluate(id => {
      const g = WaffleGroupLocal.current(id); return {head: g.events.get(g.heads.get("group-probe")), pending: g.pending().length};
    }, sourceInfo.ref.library);
    assert.equal(heads.pending, 0); assert.equal(heads.head.parents.length, 2);
    await page.keyboard.press("Escape"); await dialog.waitFor({state: "hidden"});
    // Joining an offer waits on the local writer. An ended channel must never
    // rebind and announce the offered library to the next live session.
    for (const ended of [false, true]) {
      const session = await page.evaluateHandle(async () => {
        const live = globalThis.WaffleCollabLive, messages = [], info = WaffleGroupLocal.libraries()[0];
        let bind, handlers, close, resume, pending;
        const bound = new Promise(resolve => { bind = resolve; });
        const closed = new Promise(resolve => { close = resolve; });
        globalThis.WaffleCollabLive = {session: () => ({t: true}), bindGroupLibrary(h) {
          handlers = h;
          bind();
          return {send: msg => messages.push(msg.op), close() {}};
        }};
        const d = await WaffleGroupLibraryUI.dialog({currentProject: WaffleNavHost.project}, info.id, {onClose: close});
        return {
          async offer() {
            await bound;
            await handlers.receive({op: "offer", library: {id: info.id, name: info.name}}, "peer");
            return "Join " + info.name;
          },
          block() {
            const blocked = new Promise(resolve => { resume = resolve; });
            pending = WaffleGroupLocal.edit(info, () => blocked);
          },
          async finish(end) {
            if (end) handlers.ended();
            resume();
            await pending;
            // A later write on the same queue runs after Join's async continuation.
            await WaffleGroupLocal.edit(info, () => {});
            return messages.includes("offer");
          },
          async cleanup() {
            resume?.();
            handlers?.ended();
            d.close();
            await closed;
            globalThis.WaffleCollabLive = live;
          }
        };
      });
      try {
        await dialog.getByRole("button", {name: "Find groups in session"}).click();
        const name = await session.evaluate(s => s.offer());
        const join = dialog.getByRole("button", {name, exact: true});
        await join.waitFor({state: "visible"});
        await session.evaluate(s => s.block());
        await join.click();
        assert.equal(await session.evaluate((s, end) => s.finish(end), ended), !ended);
      } finally {
        await session.evaluate(s => s.cleanup());
        await session.dispose();
      }
    }
    await restartIdentity(browser, url);
    await namingConventions(browser, url, {theme, capture});
    assert.deepEqual(errors, []);
    console.log("PASS browser group library: symbol and footprint approval, project copy and Undo/Redo, recovery, concurrent proposals and naming");
  } finally { await context.close(); }
};
