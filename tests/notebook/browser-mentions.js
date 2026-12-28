"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { chromium } = require("../support/playwright.cjs");

(async () => {
  const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: "chrome" });
  const page = await browser.newPage({ viewport: { width: 1320, height: 900 } });
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));

  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name").filter({ hasText: "Sensor board" }).waitFor();

    const setup = await page.evaluate(async () => {
      const h = WaffleNavHost, A = Waffle;
      const bank = h.project().library;
      const R = bank.find(x => x.prefix === "R") || bank[0];
      const p = A.project("Mentions Browser", [R]);
      const d = p.documents[0];
      d.name = "PowerStage";
      const r1 = { id: A.id(), kind: "part", def: R.id, ref: "R1", x: 18, y: 38, value: "10k", angle: 0 };
      const r2 = { id: A.id(), kind: "part", def: R.id, ref: "R2", x: 52, y: 38, value: "22k", angle: 0 };
      d.items = [r1, r2];
      p.signals = { signals: [{ id: A.id(), name: "VCC_3V3", legs: [{ nets: ["VCC_3V3"] }] }] };
      p.savedViews = [{ id: A.id(), name: "Overview", documentId: d.id, camera: { cx: 35, cy: 30, scale: 6 } }];
      await h.replaceProject(p, { force: true, dirty: false });
      h.selectDocument(d.id);
      WafflePref.set("collab.displayName", "Alice");
      WaffleTheme.setPreset("light");
      document.documentElement.dataset.motion = "full";
      await WaffleLazy.need("WaffleRichText");
      await WaffleRichText.ready();
      h.view().restoreCamera({ cx: 36, cy: 26, scale: 6, referenceScale: 6 });
      h.redraw();
      const note = await WaffleRichText.insert({ context: { host: h, docId: d.id, point: [8, 7] } }, "paragraph");
      return { docId: d.id, r1Id: r1.id, r2Id: r2.id, noteId: note.id };
    });

    await page.waitForFunction(docId => WaffleNavHost.currentId() === docId, setup.docId);

    // 1. Rich-text editor: both `{` fields and `@` mentions (part, savedView, person)
    const notePt = await page.evaluate(() => {
      const h = WaffleNavHost, p = h.view().worldToScreen([15, 11]), r = h.canvas().getBoundingClientRect();
      return { x: p[0] + r.left, y: p[1] + r.top };
    });
    const ed = page.locator('[role=textbox][aria-label="Engineering note"]');
    await page.mouse.dblclick(notePt.x, notePt.y);
    await ed.waitFor();
    await page.keyboard.press("Meta+a");
    await page.keyboard.type("Check {R1.V");
    await page.getByRole("option", { name: /R1\.Value/ }).waitFor();
    await page.keyboard.press("Enter");
    await page.keyboard.type(" on @R");
    const mentionList = page.locator(".ui-select-list[data-completion]");
    await mentionList.waitFor();
    await page.getByRole("option", { name: /@R1/ }).waitFor();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowUp");
    assert.ok(await ed.getAttribute("aria-activedescendant"));
    await page.keyboard.press("Enter");
    await page.keyboard.type(" see @Over");
    await page.getByRole("option", { name: /@Overview/ }).waitFor();
    await page.keyboard.press("Enter");
    await page.keyboard.type(" with @Al");
    await page.getByRole("option", { name: /@Alice/ }).waitFor();
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "Finish editing" }).click();
    await ed.waitFor({ state: "detached" });

    const richBody = await page.evaluate(id => WaffleNavHost.doc().items.find(i => i.id === id).richText, setup.noteId);
    const allRuns = richBody.blocks.flatMap(b => b.runs);
    assert.ok(allRuns.some(r => r.type === "field" && r.expression === "@R1" && r.binding?.itemId === setup.r1Id && r.binding?.field === "designator"), "live UUID binding for @R1");
    assert.ok(allRuns.some(r => typeof r.href === "string" && r.href.startsWith("waffle://")), "saved view mention stored as waffle:// link");

    // Atomic re-annotation: @R1 -> @R42
    await page.evaluate(async r1Id => {
      await WaffleLazy.need("WaffleAnnotate");
      const h = WaffleNavHost, proj = h.project();
      const prep = WaffleAnnotate.prepare(proj, { changes: [{ id: r1Id, current: "R1", proposed: "R42" }] }, {});
      h.edit(() => prep.execute(), "Re-annotate R42");
    }, setup.r1Id);

    const described = await page.evaluate(id => {
      const h = WaffleNavHost, n = h.doc().items.find(i => i.id === id);
      const layout = WaffleRichTextView.layout(h.project(), h.doc(), n);
      const runs = layout.blocks.flatMap(b => b.layout.lines.flatMap(l => l.runs));
      const aliceRun = runs.find(r => r.text.includes("@Alice"));
      return { desc: WaffleNotebook.describe(h.project(), h.doc(), n), aliceMention: !!aliceRun?.mention };
    }, setup.noteId);
    assert.match(described.desc.text, /@R42/, "rich note live updates @R1 -> @R42");
    assert.equal(described.aliceMention, false, "unresolved/person @Alice is not highlighted on canvas");

    // Follow / Jump + --accent pulse ring (and skipped under reduced motion)
    await page.evaluate(async id => {
      const h = WaffleNavHost, n = h.doc().items.find(i => i.id === id);
      const run = n.richText.blocks.flatMap(b => b.runs).find(r => r.type === "field" && r.binding?.field === "designator");
      const res = WaffleNoteFields.resolve(h.project(), h.doc(), run.expression, run.binding);
      WaffleMentions.followField(h, res);
    }, setup.noteId);
    const jumpState = await page.evaluate(() => ({
      sel: WaffleNavHost.selection(),
      pulse: WaffleMentions.pulseState()
    }));
    assert.deepEqual(jumpState.sel, [setup.r1Id], "jumping selects target part");
    assert.ok(jumpState.pulse && jumpState.pulse.docId === setup.docId && Array.isArray(jumpState.pulse.box), "transient pulse ring active on jump");

    const reducedPulse = await page.evaluate(docId => {
      document.documentElement.dataset.motion = "reduce";
      WaffleMentions.pulse(WaffleNavHost, docId, [10, 10, 20, 20]);
      return WaffleMentions.pulseState();
    }, setup.docId);
    assert.equal(reducedPulse, null, "pulse ring skipped under reduced motion");
    await page.evaluate(() => { document.documentElement.dataset.motion = "full"; });

    // 2. Annotate mode inline composer + Review Comments panel security + jump
    await page.evaluate(() => WaffleNavHost.act("comment-mode"));
    await page.waitForFunction(() => globalThis.WaffleReviewAnnotate?.isOn?.());
    const box = await page.locator("#canvas").boundingBox();
    await page.mouse.move(box.x + box.width * .62, box.y + box.height * .2);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * .62 + 90, box.y + box.height * .2 + 70, { steps: 5 });
    await page.mouse.up();

    const composer = page.locator(".ann-composer[role=dialog]:visible");
    await composer.waitFor();
    await page.keyboard.type("Verify @R4");
    await page.locator(".am-mention-list .ui-select-option", { hasText: "@R42" }).first().waitFor();
    await page.keyboard.press("Escape");
    assert.equal(await page.locator(".am-mention-list").isVisible(), false, "Escape closes completion list");
    assert.equal(await composer.isVisible(), true, "Escape on completion does not close composer");
    await page.keyboard.press("Backspace");
    await page.keyboard.type("4");
    await page.locator(".am-mention-list .ui-select-option", { hasText: "@R42" }).first().waitFor();
    await page.keyboard.press("Enter");
    assert.equal(await composer.isVisible(), true, "Enter on completion does not submit composer");
    await page.keyboard.type(" and @admin");
    await page.keyboard.press("Meta+Enter");
    await composer.waitFor({ state: "hidden" });

    // Open Comments panel, check interactive @R42 button vs inert @admin span, and reply completion
    await page.evaluate(() => WaffleNavHost.act("comments-panel"));
    const rcPanel = page.locator('[data-dock="comments"]');
    await rcPanel.waitFor({ state: "visible" });
    const designBtn = rcPanel.locator("button.ui-mention.rc-mention", { hasText: "@R42" });
    await designBtn.waitFor();
    assert.equal(await designBtn.getAttribute("href"), null);
    const inertAdmin = rcPanel.locator("span.rc-mention", { hasText: "@admin" });
    await inertAdmin.waitFor();
    assert.equal(await rcPanel.locator("button.rc-mention", { hasText: "@admin" }).count(), 0, "@admin stays inert span");
    await page.evaluate(() => WaffleNavHost.select([]));
    await designBtn.click();
    assert.deepEqual(await page.evaluate(() => WaffleNavHost.selection()), [setup.r1Id], "clicking @R42 comment mention jumps to R42");

    // Expand thread if needed & test reply @ completion
    const replyBox = rcPanel.locator("textarea.rc-input");
    if (!await replyBox.count()) await rcPanel.locator(".rc-head").first().click();
    await replyBox.waitFor();
    await replyBox.focus();
    await page.keyboard.type("Also check @R2");
    await page.locator(".am-mention-list .ui-select-option", { hasText: "@R2" }).first().waitFor();
    await page.keyboard.press("Enter");
    assert.match(await replyBox.inputValue(), /@R2/);

    // 3. Exit annotate mode back to select tool, then test To-do widget editor, Assignee kinds:["person"], auto-link, backlinks & canvas jump
    const todoId = await page.evaluate(async () => {
      if (globalThis.WaffleReviewAnnotate?.isOn?.()) WaffleNavHost.act("comment-mode");
      await Promise.all([WaffleLazy.need("WaffleSheetWidgets"), WaffleLazy.need("WaffleSheetWidgetEditor"), WaffleLazy.need("WaffleSheetWidgetRuntime"), WaffleLazy.need("WaffleLinks")]);
      const h = WaffleNavHost, d = h.doc();
      const item = {
        id: Waffle.id(), kind: "textframe", x: 10, y: 48, w: 68, h: 24, size: 1.5, text: "Checklist",
        widget: { type: "todo", state: { rows: [{ id: Waffle.id(), text: "Check circuit", done: false }] }, fallback: { type: "text", text: "Checklist" } }
      };
      h.edit(() => { d.items.push(item); }, "Add checklist");
      h.view().restoreCamera({ cx: 40, cy: 45, scale: 6, referenceScale: 6 });
      h.redraw();
      WaffleSheetWidgetEditor.open(item.id, h);
      return item.id;
    });

    const swDlg = page.locator("dialog.sw-editor[open]");
    await swDlg.waitFor();
    const itemField = swDlg.getByRole("textbox", { name: "Item", exact: true });
    await itemField.fill("");
    await itemField.focus();
    await page.keyboard.type("Verify @R4");
    const swOpt = page.locator(".am-mention-list .ui-select-option", { hasText: "@R42" }).first();
    await swOpt.waitFor();
    const swOptBox = await swOpt.boundingBox();
    assert.ok(swOptBox && swOptBox.height <= 30, "desktop mention option keeps compact height, got " + swOptBox?.height);
    await page.keyboard.press("Enter");
    assert.match(await itemField.inputValue(), /@R42/);
    // (the editor draws the pick with the change it made, a frame later)
    await page.waitForFunction(id => document.querySelector('dialog.sw-editor[open] select[aria-label="Linked object"]')?.value.includes(id), setup.r1Id);

    const assigneeField = swDlg.getByLabel("Assignee").first();
    await assigneeField.fill("");
    await assigneeField.focus();
    await page.keyboard.type("@");
    await page.locator(".am-mention-list .ui-select-option", { hasText: "@Alice" }).waitFor();
    assert.equal(await page.locator(".am-mention-list .ui-select-option", { hasText: "@R42" }).count(), 0, "Assignee kinds:['person'] excludes parts");
    await page.keyboard.press("Tab");
    assert.match(await assigneeField.inputValue(), /@Alice/);
    await swDlg.getByRole("button", { name: "Close" }).click();
    await page.locator("dialog.sw-editor").waitFor({ state: "detached" });

    // Verify todo canvas accent span, backlink edge, and canvas row jump
    const todoCheck = await page.evaluate(({ todoId, r1Id }) => {
      const h = WaffleNavHost, p = h.project(), d = h.doc();
      const item = d.items.find(i => i.id === todoId);
      const v = WaffleSheetWidgets.view(p, d, item, { host: h, mentions: WaffleMentions });
      const idx = WaffleLinks.fromProject(p);
      const backlinks = idx.backlinks({ projectId: p.id, objectId: r1Id });
      h.select([]);
      const pt = h.view().worldToScreen([item.x + 12, item.y + 6.5]), r = h.canvas().getBoundingClientRect();
      return {
        spans: v.rows[0].cells[0].spans,
        hasBacklink: backlinks.some(b => b.source.objectId === todoId && b.field === "mention"),
        clickX: pt[0] + r.left,
        clickY: pt[1] + r.top
      };
    }, { todoId, r1Id: setup.r1Id });

    assert.ok(todoCheck.spans?.some(sp => sp.text === "@R42" && sp.token === "accent"), "todo cell has accent mention span");
    assert.equal(todoCheck.hasBacklink, true, "todo @R42 indexed in backlinks");
    await page.mouse.click(todoCheck.clickX, todoCheck.clickY);
    assert.deepEqual(await page.evaluate(() => WaffleNavHost.selection()), [setup.r1Id], "clicking todo canvas row jumps to @R42");

    // Verify destroy() cleanup prevents leaked .am-mention-list nodes when panels/editors close & repaint
    await page.evaluate(() => WaffleNavHost.act("comments-panel"));
    const leaked = await page.evaluate(() => [...document.querySelectorAll(".am-mention-list")].filter(n => !n.closest(".ann-composer")).length);
    assert.equal(leaked, 0, "zero leaked .am-mention-list nodes after closing comments panel and todo editor");

    assert.deepEqual(errors, []);
    console.log("PASS browser mentions: rich notes {@, @, live re-annotation, jump & pulse}, review/annotate {@, Esc/Enter, clickable vs inert @admin}, todo {Item/Assignee completion, auto-link, accent row, backlinks, jump}");
  } finally {
    await browser.close();
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
