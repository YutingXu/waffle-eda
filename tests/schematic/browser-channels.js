"use strict";
// End-to-end Chromium browser test for Channeled Schematics (app/packages/schematic-authoring/channels.js):
// 1. Triggering Repeat as channels with no selection enters Region Picker mode; dragging
//    over the circuit selects it and opens the floating .ui-popover card.
// 2. Controls (Count stepper, Layout segmented Row/Col/Grid, net chips, option lists) update the live
//    preview; property rows do not overlap; an option chosen with the mouse keeps the card open.
// 3. "Repeat 4 channels" runs the WaffleMotion animation, commits all 4 channels + frames on the
//    sheet in one undo step, and passes model validation.
// 4. The channel group card stacks and expands; the delete guard is a dialog with Cancel focused;
//    the undo chain reverts everything; multi-selection Properties and the touch stepper still work.
// 5. In a 1024×600 window the repeater fits with its actions in view, shows one warning to a line (net
//    conflicts first), is modal only while it has the focus, and repeats a typed count with one Enter.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const {chromium} = require("../support/playwright.cjs");

async function browserChannels(browser) {
  let ownBrowser = false;
  if (!browser) {
    const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
    const executablePath = process.env.CHROME || (fs.existsSync(macChrome) ? macChrome : undefined);
    browser = await chromium.launch({headless: true, ...(executablePath ? {executablePath} : {})});
    ownBrowser = true;
  }
  const page = await browser.newPage({viewport: {width: 1400, height: 900}});
  try {
    const errors = [];
    page.on("pageerror", err => errors.push(err.message));

    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    // Dismiss start page if shown and ensure we are on the built-in example schematic
    await page.waitForFunction(() => !!globalThis.WaffleNavHost?.doc?.());
    const startDialog = page.locator("dialog.sp-dialog[open]");
    if (await startDialog.count()) {
      const sampleBtn = startDialog.locator('[data-start-action="demo"]').first();
      if (await sampleBtn.count()) {
        await sampleBtn.click();
        await page.locator("#doc-name").filter({hasText: "Sensor board"}).waitFor();
      } else {
        await page.keyboard.press("Escape");
      }
    }

    await page.evaluate(() => {
      const H = WaffleNavHost, p = H.project(), sch = p.documents.find(d => d.kind === "schematic");
      if (H.doc().id !== sch.id) H.selectDocument(sch.id);
      H.act("fit");
    });
    await page.waitForFunction(() => WaffleNavHost.doc().kind === "schematic" && !globalThis.WaffleMotion?.active());

    const origCount = await page.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "part").length);
    assert.ok(origCount >= 3, "example schematic has parts");

    // 1. Trigger with empty selection -> enters Region Picker mode; verify touch drag on empty canvas works without panning
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleCanvasInput");
      WaffleNavHost.select([]);
      WaffleNavHost.act("sch-repeat-channels");
    });
    await page.waitForFunction(() => !!globalThis.WaffleSchChannels?.active?.());

    // Drag across the entire schematic bounds on the canvas using a real CDP touch drag starting on empty space
    const dragCoords = await page.evaluate(() => {
      const H = WaffleNavHost, d = H.doc(), b = Waffle.docBounds(d, H.defs());
      const r = H.canvas().getBoundingClientRect();
      const s0 = H.view().worldToScreen([b[0] - 8, b[1] - 8]);
      const s1 = H.view().worldToScreen([b[2] + 8, b[3] + 8]);
      return {x0: r.left + s0[0], y0: r.top + s0[1], x1: r.left + s1[0], y1: r.top + s1[1], cam: H.view().camera()};
    });
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Input.dispatchTouchEvent", {type: "touchStart", touchPoints: [{id: 1, x: dragCoords.x0, y: dragCoords.y0}]});
    for (let k = 1; k <= 6; k++) {
      await cdp.send("Input.dispatchTouchEvent", {type: "touchMove", touchPoints: [{id: 1, x: dragCoords.x0 + (dragCoords.x1 - dragCoords.x0) * k / 6, y: dragCoords.y0 + (dragCoords.y1 - dragCoords.y0) * k / 6}]});
    }
    // Check camera before touchEnd, since opening the repeater card intentionally runs fitBeside() on the preview bounds.
    const camDuringTouch = await page.evaluate(() => WaffleNavHost.view().camera());
    assert.ok(Math.abs(camDuringTouch.cx - dragCoords.cam.cx) < 1e-6 && Math.abs(camDuringTouch.cy - dragCoords.cam.cy) < 1e-6, "touch drag in Region Picker did not pan the canvas");
    await cdp.send("Input.dispatchTouchEvent", {type: "touchEnd", touchPoints: []});

    // Floating .ui-popover card opens
    const card = page.locator(".sch-channels-card");
    await card.waitFor({state: "visible"});
    assert.equal(await card.locator(".ui-section-title").first().textContent(), "Repeat as channels");

    // The card's property rows stack without overlapping.
    const rows = await card.locator(".ui-prop-row").evaluateAll(list => list.filter(r => r.offsetParent).map(r => r.getBoundingClientRect()).map(r => [r.top, r.bottom]));
    assert.ok(rows.length >= 6, "card is built from property rows");
    for (let i = 1; i < rows.length; i++) assert.ok(rows[i][0] >= rows[i - 1][1] - 0.5, "property row " + i + " does not overlap the row above it");

    // The card is no part of the right side bar: folding that away leaves the card's width alone.
    const cardWidth = () => card.evaluate(n => n.offsetWidth);
    const openWidth = await cardWidth();
    await page.evaluate(() => WaffleNavHost.act("toggle-right"));
    assert.equal(await cardWidth(), openWidth, "the card keeps its width without the side bar");
    await page.evaluate(() => WaffleNavHost.act("toggle-right"));

    // Choosing an option with the mouse keeps the card open; Escape with the list open closes only the list.
    const naming = card.locator('select[aria-label="Designator naming"]');
    const optionList = page.locator(".ui-select-list");
    await naming.click();
    await optionList.waitFor({state: "visible"});
    await optionList.locator(".ui-select-option", {hasText: "Sequential"}).click();
    assert.equal(await naming.inputValue(), "sequence", "option chosen with the mouse");
    assert.ok(await card.isVisible(), "choosing an option keeps the card open");
    await naming.click();
    await optionList.waitFor({state: "visible"});
    await page.keyboard.press("Escape");
    await optionList.waitFor({state: "hidden"});
    assert.ok(await card.isVisible(), "Escape closes the option list, not the card");
    await naming.click();
    await optionList.locator(".ui-select-option", {hasText: "Suffix"}).click();
    assert.equal(await naming.inputValue(), "suffix");

    // 2. Test interactive controls: switch to Grid layout, toggle a net chip, switch back to 4 channels
    await card.locator('.ui-segment:has-text("Grid")').click();
    assert.equal(await card.locator('.ui-segment:has-text("Grid")').getAttribute("aria-checked"), "true");

    const vinChip = card.locator('.ui-chips .ui-chip').first();
    if (await vinChip.count()) {
      const before = await vinChip.getAttribute("aria-pressed");
      await vinChip.click();
      assert.notEqual(await vinChip.getAttribute("aria-pressed"), before, "net chip toggled");
      await vinChip.click();
      assert.equal(await vinChip.getAttribute("aria-pressed"), before, "net chip restored");
    }

    // An out-of-range count is clamped, or rejected and marked; Repeat never commits it.
    const countInput = card.locator(".ui-stepper input").first();
    const goBtn = card.locator('button[data-variant="primary"]');
    await countInput.fill("999");
    await countInput.press("Tab");
    await countInput.evaluate(i => new Promise(done => { const t = setInterval(() => { if (i.value === "64" || i.getAttribute("aria-invalid") === "true") { clearInterval(t); done(); } }, 20); }));
    const clamped = await countInput.inputValue();
    if (clamped === "64") assert.equal(await goBtn.textContent(), "Repeat 64 channels");
    else {
      assert.equal(await countInput.getAttribute("aria-invalid"), "true", "out-of-range count is marked");
      assert.equal(await goBtn.isDisabled(), true, "Repeat is disabled for an out-of-range count");
    }
    await countInput.fill("4");
    await countInput.press("Tab");
    await countInput.evaluate(i => new Promise(done => { const t = setInterval(() => { if (!i.hasAttribute("aria-invalid")) { clearInterval(t); done(); } }, 20); }));
    assert.equal(await countInput.getAttribute("aria-invalid"), null, "a count in range is valid again");
    assert.equal(await goBtn.isDisabled(), false);
    assert.equal(await goBtn.textContent(), "Repeat 4 channels");

    // 3. Click Repeat 4 channels -> triggers exploding animation and commits
    await goBtn.click();
    await card.waitFor({state: "hidden"}).catch(() => {});

    // Wait for explosion animation to finish cleanly
    await page.waitForFunction(() => !globalThis.WaffleSchChannels?.exploding?.(), {timeout: 4000});

    const afterState = await page.evaluate(() => {
      const p = WaffleNavHost.project(), d = WaffleNavHost.doc();
      Waffle.validate(p);
      return {
        parts: d.items.filter(i => i.kind === "part").map(i => i.ref),
        frames: d.items.filter(i => WaffleSchObjects.isFrame(i)).map(i => i.text)
      };
    });

    assert.equal(afterState.parts.length, origCount * 4, "4x parts committed");
    assert.deepEqual(afterState.frames, ["CH1", "CH2", "CH3", "CH4"], "CH1..CH4 frames created");
    for (const k of [1, 2, 3, 4]) assert.ok(afterState.parts.includes("R1_CH" + k), "has R1_CH" + k);

    // 4. Create an override on CH2, open the channel group card, verify .ui-list/.ui-row overrides, and stack/expand
    const ch2HitWorld = await page.evaluate(() => {
      const H = WaffleNavHost, d = H.doc();
      const g = d.channelGroups[0];
      const r1Ch2 = d.items.find(i => i.ref === "R1_CH2");
      WaffleSchChannels.prepareSettle(d);
      H.edit(() => { r1Ch2.value = "47k"; }, "Override R1_CH2");
      WaffleSchChannels.openGroupPopover(g.id, g.channels[0].id);
      return {x: r1Ch2.x, y: r1Ch2.y, id: r1Ch2.id};
    });

    const groupCard = page.locator('.sch-channels-card[aria-label^="Channels"]');
    await groupCard.waitFor({state: "visible"});
    assert.ok(await groupCard.locator(".ui-list .ui-row").count() >= 1, "override diff uses standard .ui-list .ui-row");

    // Click Stacked in the Display segmented control -> stacks CH2..CH4 behind CH1
    await groupCard.locator('.ui-segment:has-text("Stacked")').click();
    await page.waitForFunction(() => !globalThis.WaffleSchChannels?.exploding?.(), {timeout: 4000});

    const stackedCheck = await page.evaluate(pt => {
      const H = WaffleNavHost, d = H.doc(), pane = H.panes().find(p => p.docId === d.id);
      const hit = H.hitAt([pt.x, pt.y]);
      const hidden = WaffleSchChannels.hiddenIds(d);
      const projHidden = (globalThis.WaffleChecksCross?.projected?.(H, d) || []).filter(b => b._partId && hidden.has(b._partId)).length;
      const box = pane?.canvas.getBoundingClientRect();
      const sPt = pane && box ? [box.left + (pt.x - pane.vx) * pane.scale, box.top + (pt.y - pane.vy) * pane.scale] : null;
      const hiddenMarker = sPt ? globalThis.WaffleSchMarkers?.markerAt?.(pane, sPt[0], sPt[1]) : null;
      return {
        collapsed: !!d.channelGroups[0].collapsed,
        hiddenCount: hidden?.size || 0,
        hitId: hit?.id || null,
        projHidden,
        hiddenMarker: !!hiddenMarker
      };
    }, ch2HitWorld);
    assert.equal(stackedCheck.collapsed, true, "group marked collapsed");
    assert.ok(stackedCheck.hiddenCount > 0, "secondary channel items hidden");
    assert.notEqual(stackedCheck.hitId, ch2HitWorld.id, "hidden CH2 item is not hit-tested when stacked");
    assert.equal(stackedCheck.projHidden, 0, "projected cross badges exclude hidden channel items when stacked");
    assert.equal(stackedCheck.hiddenMarker, false, "schematic ERC marker hit-testing skips hidden channel items");

    // Click Expanded -> unfolds channels back out
    await groupCard.locator('.ui-segment:has-text("Expanded")').click();
    await page.waitForFunction(() => !globalThis.WaffleSchChannels?.exploding?.(), {timeout: 4000});

    const expandedCheck = await page.evaluate(pt => {
      const H = WaffleNavHost, d = H.doc();
      const hit = H.hitAt([pt.x, pt.y]);
      return {
        collapsed: !!d.channelGroups[0].collapsed,
        hiddenCount: WaffleSchChannels.hiddenItems(d)?.size || 0,
        hitId: hit?.id || null
      };
    }, ch2HitWorld);
    assert.equal(expandedCheck.collapsed, false, "group expanded again");
    assert.equal(expandedCheck.hiddenCount, 0, "no hidden items when expanded");
    assert.equal(expandedCheck.hitId, ch2HitWorld.id, "CH2 item is hit-tested again after expanding");

    await page.keyboard.press("Escape");
    await groupCard.waitFor({state: "hidden"});

    // Deleting in a linked channel asks first. Undo brings the objects back, so no answer is red.
    const guard = page.locator("dialog[open]");
    const countsNow = () => page.evaluate(() => ({
      parts: WaffleNavHost.doc().items.filter(i => i.kind === "part").length,
      frames: WaffleNavHost.doc().items.filter(i => WaffleSchObjects.isFrame(i)).length
    }));
    await page.evaluate(id => { WaffleNavHost.select([id], id); WaffleNavHost.act("delete"); }, ch2HitWorld.id);
    await guard.waitFor({state: "visible"});
    assert.equal(await page.evaluate(() => document.activeElement?.textContent), "Delete in all channels", "the primary has the focus");
    assert.equal(await guard.locator('button[data-variant="danger"]').count(), 0, "nothing in the question is final");
    await page.keyboard.press("Escape");
    await guard.waitFor({state: "hidden"});
    assert.deepEqual(await countsNow(), {parts: origCount * 4, frames: 4}, "Cancel deletes nothing");

    // A linked channel frame deleted in all channels removes every channel's frame.
    await page.evaluate(() => {
      const d = WaffleNavHost.doc(), g = d.channelGroups[0], id = g.channels[1].frameId;
      WaffleNavHost.select([id], id);
      WaffleNavHost.act("delete");
    });
    await guard.locator("button", {hasText: "Delete in all channels"}).click();
    await guard.waitFor({state: "hidden"});
    assert.deepEqual(await countsNow(), {parts: origCount * 4, frames: 0}, "every channel frame deleted");
    await page.evaluate(() => WaffleNavHost.act("undo"));
    assert.deepEqual(await countsNow(), {parts: origCount * 4, frames: 4}, "one undo restores the frames");

    // Cutting through the guard copies first.
    const copied = await page.evaluate(id => {
      const H = WaffleNavHost, act = H.act, calls = [];
      H.act = (a, ...rest) => { calls.push(a); return act.call(H, a, ...rest); };
      globalThis.__channelActs = calls;
      H.select([id], id);
      H.act("cut");
      return calls;
    }, ch2HitWorld.id);
    assert.deepEqual(copied, ["cut"]);
    await guard.locator("button", {hasText: "Unlink and cut here"}).click();
    await guard.waitFor({state: "hidden"});
    assert.ok(await page.evaluate(() => __channelActs.includes("copy")), "cut copies before it deletes");
    assert.equal((await countsNow()).parts, origCount * 4 - 1, "cut removed the object from this channel only");
    await page.evaluate(() => WaffleNavHost.act("undo"));

    // With a locked object beside it, the guard takes and copies only the other one, and counts the locked one.
    for (const [action, button, gone, said] of [["cut", "Unlink and cut here", 1, "1 object cut (1 locked kept)"], ["cut", "Cut in all channels", 4, "1 object cut in all channels (1 locked kept)"],
      ["delete", "Unlink and delete here", 1, "1 object deleted (1 locked kept)"], ["delete", "Delete in all channels", 4, "1 object deleted in all channels (1 locked kept)"]]) {
      const locked = await page.evaluate(([id, action]) => {
        const H = WaffleNavHost, d = H.doc(), members = new Set(Object.values(d.channelGroups[0].channels[1].members)), other = d.items.find(i => i.kind === "part" && i.id !== id && members.has(i.id));
        H.edit(() => { other.locked = true; }, "Lock", [other]);
        H.select([id, other.id], id); H.act(action);
        return other.id;
      }, [ch2HitWorld.id, action]);
      await guard.locator("button", {hasText: button}).click();
      await guard.waitFor({state: "hidden"});
      assert.equal((await countsNow()).parts, origCount * 4 - gone, button);
      assert.deepEqual(await page.evaluate(() => [document.querySelector("#status").textContent, WaffleNavHost.selection()]), [said, [locked]], button);
      if (action === "cut") assert.deepEqual(await page.evaluate(() => WaffleNavHost.clipboard().items.filter(i => i.kind === "part").map(i => i.id)), [ch2HitWorld.id], button + ": the clipboard");
      await page.evaluate(() => { WaffleNavHost.act("undo"); WaffleNavHost.act("undo"); });
    }

    // A locked copy follows its Master after the edit is checked: it is said to have followed, not to be kept.
    const followed = await page.evaluate(async id => {
      const H = WaffleNavHost, g = H.doc().channelGroups[0], item = id => H.doc().items.find(i => i.id === id), at = () => [item(id).x, item(id).y];
      const key = Object.keys(g.channels[1].members).find(k => g.channels[1].members[k] === id), master = g.channels.find(c => c.role === "master").members[key];
      H.edit(() => { item(id).locked = true; }, "Lock", [item(id)]);
      H.select([master, id], master); H.canvas().focus();
      const before = at(); H.executeKey("nudge", [0, -1]);
      const now = at(), said = document.querySelector("#status").textContent;
      H.act("undo"); H.act("undo");
      return {moved: now[1] - before[1], said};
    }, ch2HitWorld.id);
    assert.ok(Math.abs(followed.moved + 1.27) < 1e-6, "the copy moves with its Master");
    assert.equal(followed.said, "1 object moved (1 locked object followed).");

    // Undo override -> collapse -> expand -> commit (4 undo steps total)
    await page.evaluate(() => {
      WaffleNavHost.act("undo"); // expand
      WaffleNavHost.act("undo"); // collapse
      WaffleNavHost.act("undo"); // override
      WaffleNavHost.act("undo"); // repeat 4 channels
    });
    const undone = await page.evaluate(() => ({
      parts: WaffleNavHost.doc().items.filter(i => i.kind === "part").length,
      frames: WaffleNavHost.doc().items.filter(i => WaffleSchObjects.isFrame(i)).length
    }));
    assert.equal(undone.parts, origCount, "undo chain restored original part count");
    assert.equal(undone.frames, 0, "undo chain removed generated frames");

    // Properties for a schematic multi-selection keep the shared fields and offer Repeat as channels.
    await page.evaluate(() => {
      const ids = WaffleNavHost.doc().items.filter(i => i.kind === "part").slice(0, 2).map(i => i.id);
      WaffleNavHost.select(ids, ids[0]);
    });
    const inspector = page.locator("#inspector");
    await inspector.locator("button", {hasText: "Repeat as channels…"}).waitFor();
    assert.ok(await inspector.locator("input, select").count() > 0, "multi-selection shows shared fields");

    assert.deepEqual(errors, [], "no page errors: " + errors.join("; "));
    // On a touch screen the count stepper still shows its number.
    const touch = await browser.newContext({viewport: {width: 1024, height: 768}, hasTouch: true});
    const tpage = await touch.newPage();
    try {
      await tpage.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
      await tpage.waitForFunction(() => !!globalThis.WaffleNavHost?.doc?.());
      const start = tpage.locator("dialog.sp-dialog[open] [data-start-action=demo]");
      if (await start.count()) {
        await start.click();
        await tpage.locator("#doc-name").filter({hasText: "Sensor board"}).waitFor();
      }
      await tpage.evaluate(() => {
        const H = WaffleNavHost, sch = H.project().documents.find(d => d.kind === "schematic");
        if (H.doc().id !== sch.id) H.selectDocument(sch.id);
        const ids = H.doc().items.filter(i => i.kind === "part").map(i => i.id);
        H.select(ids, ids[0]);
        H.act("sch-repeat-channels");
      });
      const value = tpage.locator(".sch-channels-card .ui-stepper-value").first();
      await value.waitFor({state: "visible"});
      assert.ok((await value.boundingBox()).width >= 24, "touch stepper keeps room for its number");
    } finally {
      await touch.close();
    }
    await settleUndo(browser);
    // A small window: the repeater fits the stage with Repeat in view, puts each warning on a
    // line of its own (nets the channels would join first), leaves its modal state when Tab leaves it, and
    // repeats a typed count with one Enter.
    const small = await browser.newContext({viewport: {width: 1024, height: 600}});
    const spage = await small.newPage();
    try {
      const serrors = [];
      spage.on("pageerror", err => serrors.push(err.message));
      await spage.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
      await spage.waitForFunction(() => !!globalThis.WaffleNavHost?.doc?.());
      const start = spage.locator("dialog.sp-dialog[open] [data-start-action=demo]");
      if (await start.count()) {
        await start.click();
        await spage.locator("#doc-name").filter({hasText: "Sensor board"}).waitFor();
      }
      const conflict = await spage.evaluate(async () => {
        await WaffleLazy.need("WaffleSchChannels");
        const H = WaffleNavHost, sch = H.project().documents.find(d => d.kind === "schematic");
        if (H.doc().id !== sch.id) H.selectDocument(sch.id);
        H.act("fit");
        const d = H.doc(), items = H.view().enclosed(d, H.defs(), [96, 55, 150, 96], {hidden: new Set()});
        const nets = WaffleSchChannels.analyzeSelection(d, H.defs(), WaffleSchChannels.collectSelection(d, H.defs(), items.map(i => i.id), {}).items).nets;
        const name = nets[0].name + "_CH2";
        H.edit(() => { d.items.push({id: "test-conflict", kind: "netlabel", text: name, x: 20, y: 20}); }, "Net label");
        H.select(items.map(i => i.id), items[0].id);
        H.act("sch-repeat-channels");
        return name;
      });
      const scard = spage.locator(".sch-channels-card");
      await scard.waitFor({state: "visible"});
      await spage.waitForTimeout(300);
      const fit = await scard.evaluate(card => {
        const st = card.parentElement.getBoundingClientRect(), r = card.getBoundingClientRect();
        const buttons = [...card.querySelectorAll(".ui-dialog-actions button")].map(b => {
          const q = b.getBoundingClientRect(), hit = document.elementFromPoint(q.left + q.width / 2, q.top + q.height / 2);
          return {text: b.textContent, inStage: q.top >= st.top && q.bottom <= st.bottom && q.bottom <= innerHeight, hit: !!hit && b.contains(hit)};
        });
        return {inside: r.top >= st.top && r.bottom <= st.bottom + 0.5, buttons, submitButtons: card.querySelectorAll("button:not([type=button])").length};
      });
      assert.ok(fit.inside, "the repeater stays inside a short stage");
      assert.equal(fit.buttons.length, 1, "a popover that commits has its primary and no Cancel");
      for (const b of fit.buttons) assert.ok(b.inStage && b.hit, b.text + " is in view and clickable at 1024×600");
      assert.equal(fit.submitButtons, 0, "no button in the repeater form submits it");
      const warnings = await scard.locator('.ui-status-line[data-tone="warning"]').allTextContents();
      assert.ok(warnings.length >= 2, "each warning has a line of its own: " + warnings.join(" | "));
      assert.ok(warnings[0].includes(conflict) && warnings[0].includes("already used on this sheet"), "the net conflict comes first: " + warnings[0]);
      for (const w of warnings) assert.ok(!w.includes(" · "), "one note to a line: " + w);

      // Tab out of the card drops its modal state, so the shortcuts of what has the focus work; back in, it returns.
      assert.equal(await scard.getAttribute("data-modal"), "true", "the card is modal while it has the focus");
      let left = false;
      for (let k = 0; k < 40 && !left; k++) {
        await spage.keyboard.press("Tab");
        left = await spage.evaluate(() => !!document.activeElement && document.activeElement !== document.body && !document.activeElement.closest(".sch-channels-card"));
      }
      assert.ok(left, "Tab leaves the card");
      assert.equal(await scard.getAttribute("data-modal"), null, "a card without the focus is not modal");
      const countField = scard.locator(".ui-stepper input").first();
      await countField.focus();
      assert.equal(await scard.getAttribute("data-modal"), "true", "focus back in the card makes it modal again");

      // One Enter after typing a count repeats that count.
      await countField.fill("3");
      await countField.press("Enter");
      await scard.waitFor({state: "hidden"});
      await spage.waitForFunction(() => !globalThis.WaffleSchChannels?.exploding?.(), {timeout: 4000});
      assert.equal(await spage.evaluate(() => WaffleNavHost.doc().channelGroups?.[0]?.channels.length), 3, "one Enter repeats the typed count");

      // Repeat on objects of a channel group manages that group, and says so.
      await spage.evaluate(() => {
        const ids = WaffleNavHost.doc().channelGroups[0].channels[1].members, list = Object.values(ids).slice(0, 2);
        WaffleNavHost.select(list, list[0]);
      });
      await spage.locator("#inspector button", {hasText: "Manage channel group…"}).waitFor();
      // The Edit menu says the same (#387), and goes back to Repeat for objects of no group. Its text
      // follows the selection before the menu opens, as Quick Search reads it from there.
      const editLabel = async () => {
        const read = () => spage.evaluate(() => WaffleNavCommon.menuLabel(document.querySelector('.work-menu[data-menu="edit"] [data-action="sch-repeat-channels"]')));
        await spage.evaluate(() => new Promise(requestAnimationFrame));
        const closed = await read();
        await spage.locator('.work-menu[data-menu="edit"] > summary').click();
        assert.equal(await read(), closed, "opening the menu does not change its text");
        await spage.keyboard.press("Escape");
        return closed;
      };
      // Quick Search reads the menu's wording for its command.
      const searchLabel = async () => {
        await spage.evaluate(() => WaffleNavCommon.openPalette("search"));
        const palette = spage.locator("dialog#palette");
        await palette.getByRole("combobox").fill(">channel");
        const hit = palette.getByRole("listbox").getByText(/^(Manage channel group|Repeat as channels)…$/).first();
        const label = await hit.textContent();
        await spage.keyboard.press("Escape");
        await palette.waitFor({state: "hidden"});
        return label;
      };
      assert.equal(await editLabel(), "Manage channel group…", "the Edit menu manages the selection's group");
      assert.equal(await searchLabel(), "Manage channel group…", "Quick Search manages the selection's group");
      // A channel's frame shows Manage channel group… once, in its Channel section.
      await spage.evaluate(() => { const id = WaffleNavHost.doc().channelGroups[0].channels[1].frameId; WaffleNavHost.select([id], id); });
      await spage.locator("#inspector button", {hasText: "Unlink "}).waitFor();
      assert.equal(await spage.locator("#inspector button", {hasText: "Manage channel group…"}).count(), 1, "a channel frame shows Manage channel group… once");
      assert.equal(await spage.locator("#inspector button", {hasText: "Repeat frame as channels…"}).count(), 0);
      // The canvas menu of that frame takes its label from the same owner as the Edit menu.
      await spage.evaluate(() => WaffleNavHost.canvas().focus());
      await spage.keyboard.press("Shift+F10");
      const frameMenu = spage.getByRole("menu").first();
      await frameMenu.getByRole("menuitem", {name: "Manage channel group…"}).waitFor({timeout: 5000});
      assert.equal(await frameMenu.getByRole("menuitem", {name: /Repeat .*as Channels/}).count(), 0, "the frame's canvas menu manages its group");
      await spage.keyboard.press("Escape");
      await spage.evaluate(() => {
        const d = WaffleNavHost.doc(), owned = new Set(d.channelGroups.flatMap(g => g.channels.flatMap(c => [c.frameId, ...Object.values(c.members || {})])));
        const free = d.items.find(i => i.kind === "part" && !owned.has(i.id));
        WaffleNavHost.select([free.id], free.id);
      });
      assert.equal(await editLabel(), "Repeat as channels…", "the Edit menu repeats objects of no group");
      assert.equal(await searchLabel(), "Repeat as channels…", "Quick Search repeats objects of no group");
      // Members of two groups: Repeat opens no card (it says the selection overlaps a group), so no entry offers to manage one.
      const two = await spage.evaluate(() => {
        const H = WaffleNavHost, C = WaffleSchChannels, p = H.project(), d = H.doc(), defs = H.defs();
        const owned = new Set(d.channelGroups.flatMap(g => g.channels.flatMap(c => [c.frameId, ...Object.values(c.members || {})])));
        const free = d.items.find(i => i.kind === "part" && !owned.has(i.id));
        H.edit(() => { C.applyPlan(p, d, C.buildPlan(p, d, defs, [free.id], {count: 2, wrapFrames: true})); }, "Second group");
        const [g1, g2] = d.channelGroups, list = [Object.values(g1.channels[0].members)[0], Object.values(g2.channels[0].members)[0]];
        H.select(list, list[0]);
        return d.channelGroups.length;
      });
      assert.equal(two, 2);
      assert.equal(await editLabel(), "Repeat as channels…", "members of two groups: the Edit menu does not offer to manage one");
      await spage.locator("#inspector button", {hasText: "Repeat as channels…"}).waitFor();
      assert.equal(await spage.locator("#inspector button", {hasText: "Manage channel group…"}).count(), 0, "nor does Properties");
      assert.deepEqual(serrors, [], "no page errors: " + serrors.join("; "));
    } finally {
      await small.close();
    }
    console.log("Channeled schematics browser test passed.");
  } finally {
    await page.close();
    if (ownBrowser) await browser.close();
  }
}

// What settling changes in the channel groups is in the same undo step as the edit (every path: a hinted
// edit, Delete, a drag); a drag's rubber-band stub keeps a linked channel linked; "Unlink and delete
// here" on a mixed selection still deletes the Master's copies in the linked channels; the unlink
// message outlasts the paste's own.
async function settleUndo(browser) {
  const page = await browser.newPage({viewport: {width: 1400, height: 900}});
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => !!globalThis.WaffleNavHost?.doc?.());
    const start = page.locator("dialog.sp-dialog[open] [data-start-action=demo]");
    if (await start.count()) {
      await start.click();
      await page.locator("#doc-name").filter({hasText: "Sensor board"}).waitFor();
    }
    await page.evaluate(async () => {
      const H = WaffleNavHost, sch = H.project().documents.find(d => d.kind === "schematic");
      if (H.doc().id !== sch.id) H.selectDocument(sch.id);
      await WaffleLazy.need("WaffleSchChannels");
      const d = H.doc(), C = WaffleSchChannels;
      H.edit(() => C.applyPlan(H.project(), d, C.buildPlan(H.project(), d, H.defs(), d.items.map(i => i.id), {count: 3, includeAttached: true, layout: "col"})), "Repeat");
    });
    const state = () => page.evaluate(() => {
      const d = WaffleNavHost.doc(), g = d.channelGroups[0], v = r => d.items.find(i => i.ref === r)?.value ?? null;
      return {n: d.items.length, roles: g.channels.map(c => c.role), members: g.channels.map(c => Object.keys(c.members).length),
        overrides: g.channels.map(c => Object.keys(c.overrides || {}).length), dx: g.channels.map(c => c.dx), R1: ["R1_CH1", "R1_CH2", "R1_CH3"].map(v)};
    });
    const undo = () => page.evaluate(() => WaffleNavHost.act("undo"));
    const s0 = await state();
    assert.deepEqual(s0.roles, ["master", "linked", "linked"]);

    // An override made by a hinted edit (the Properties panel) goes with its undo.
    await page.evaluate(() => { const H = WaffleNavHost, it = H.doc().items.find(i => i.ref === "R1_CH2"); H.edit(() => { it.value = "99k"; }, "Value", [it]); });
    assert.deepEqual((await state()).overrides, [0, 1, 0]);
    await undo();
    assert.deepEqual((await state()).overrides, [0, 0, 0], "undo takes the override back");

    // Adding inside a linked channel unlinks it; undo links it again.
    await page.evaluate(() => {
      const H = WaffleNavHost, d = H.doc(), f = d.items.find(i => i.id === d.channelGroups[0].channels[1].frameId);
      const part = {...JSON.parse(JSON.stringify(d.items.find(i => i.ref === "R1_CH2"))), id: Waffle.id(), ref: "R99", x: f.x + f.w / 2, y: f.y + f.h / 2};
      delete part.channel; delete part.channelGroup; delete part.sourceLink;
      H.edit(() => { d.items.push(part); }, "Add", [part]);
    });
    assert.deepEqual((await state()).roles, ["master", "unlinked", "linked"]);
    await undo();
    assert.deepEqual((await state()).roles, s0.roles, "undo relinks the channel");

    // Deleting a Master part removes its copies; undo brings back the parts and their membership.
    await page.evaluate(() => { const H = WaffleNavHost; H.select([H.doc().items.find(i => i.ref === "R1_CH1").id]); H.act("delete"); });
    assert.deepEqual((await state()).R1, [null, null, null]);
    await undo();
    assert.deepEqual((await state()).members, s0.members, "undo restores every channel's members");
    await page.evaluate(() => { const H = WaffleNavHost, it = H.doc().items.find(i => i.ref === "R1_CH1"); H.edit(() => { it.value = "47k"; }, "Value", [it]); });
    assert.deepEqual((await state()).R1, ["47k", "47k", "47k"], "the restored copies follow Master again");
    await undo();

    // Moving the Master frame with its contents keeps the channels where they are; undo restores the offsets.
    await page.evaluate(() => {
      const H = WaffleNavHost, g = H.doc().channelGroups[0], ids = new Set([g.channels[0].frameId, ...Object.values(g.channels[0].members)]);
      const moved = H.doc().items.filter(i => ids.has(i.id));
      H.edit(() => { for (const i of moved) Waffle.moveItem(i, 10.16, 0); }, "Nudge", () => moved);
    });
    assert.notDeepEqual((await state()).dx, s0.dx);
    await undo();
    assert.deepEqual((await state()).dx, s0.dx, "undo restores the channel offsets");

    // Dragging a linked part adds a rubber-band stub: the channel stays linked with the move as an override.
    await page.evaluate(() => WaffleNavHost.act("fit"));
    await page.waitForTimeout(300);
    const drag = await page.evaluate(() => {
      const H = WaffleNavHost, it = H.doc().items.find(i => i.ref === "C1_CH3"), b = Waffle.bounds(Waffle.itemPoints(it, H.defs().get(it.def), "schematic"));
      const w = [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2], r = H.canvas().getBoundingClientRect(), a = H.view().worldToScreen(w), z = H.view().worldToScreen([w[0], w[1] + 5.08]);
      H.setTool("select"); H.select([it.id]);
      return {a: [r.left + a[0], r.top + a[1]], b: [r.left + z[0], r.top + z[1]]};
    });
    await page.mouse.move(...drag.a);
    await page.mouse.down();
    for (let k = 1; k <= 8; k++) await page.mouse.move(drag.a[0], drag.a[1] + (drag.b[1] - drag.a[1]) * k / 8);
    await page.mouse.up();
    const dragged = await state();
    assert.equal(dragged.n, s0.n + 1, "the drag added a stub wire");
    assert.deepEqual(dragged.roles, s0.roles, "the stub does not unlink the channel");
    assert.ok(dragged.overrides[2] > 0, "the move is an override");
    await undo();
    const undragged = await state();
    assert.deepEqual([undragged.n, undragged.overrides], [s0.n, [0, 0, 0]], "one undo takes back the drag, the stub and the override");

    // Pasting into a linked channel unlinks it, and the message stays after the paste's own.
    await page.evaluate(() => { const H = WaffleNavHost; H.select([H.doc().items.find(i => i.ref === "J1_CH1").id]); H.act("copy"); H.act("paste"); });
    // Paste reads the clipboard before it arms the tool: a click sent before that is not a paste click and is lost.
    await page.waitForFunction(() => WaffleNavHost.tool() === "paste");
    const at = await page.evaluate(() => {
      const H = WaffleNavHost, d = H.doc(), f = d.items.find(i => i.id === d.channelGroups[0].channels[1].frameId), r = H.canvas().getBoundingClientRect(), q = H.view().worldToScreen([f.x + f.w - 12, f.y + 6]);
      return [r.left + q[0], r.top + q[1]];
    });
    await page.mouse.move(at[0] - 5, at[1]);
    await page.mouse.move(...at);
    await page.mouse.click(...at);
    await page.waitForFunction(() => /CH2 unlinked/.test(document.getElementById("status").textContent));
    await undo();

    // "Unlink and delete here" with the Master's part and a linked channel's part.
    await page.evaluate(() => { const H = WaffleNavHost, d = H.doc(); H.select(["R1_CH1", "R2_CH2"].map(r => d.items.find(i => i.ref === r).id)); H.act("delete"); });
    await page.locator("dialog[open] button", {hasText: "Unlink and delete here"}).click();
    await page.locator("dialog[open]").waitFor({state: "hidden"});
    const guarded = await state();
    assert.deepEqual(guarded.roles, ["master", "unlinked", "linked"]);
    assert.equal(guarded.R1[2], null, "the linked channel loses the Master's deleted part too");
    assert.deepEqual(errors, [], "no page errors: " + errors.join("; "));
  } finally {
    await page.close();
  }
}

module.exports = browserChannels;

if (require.main === module) {
  browserChannels().catch(err => {
    console.error(err);
    process.exit(1);
  });
}
