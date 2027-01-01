"use strict";
// Datasheet reader: graduated default-on & explicit opt-out, Window › Panels › Datasheet,
// Quick Search filtering, editable pager, rail/outline/narrow drawer, true-scale zoom & pan,
// multi-match find & highlights, snip state machine + Place on sheet + reopen, pin-table,
// drop PDF, part inspector integration, project list and missing source.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const S = require("../support/docs-family-ui.cjs");
const {fixture} = require("../support/datasheet-pdf.cjs");

module.exports = async function datasheetsUI(browser) {
  const page = await S.editor(browser);
  // Dock relayouts (tab switches, reopening a panel) re-apply the dock's saved sizes and drop this test's
  // wide right dock, so put it back and wait for the reader to settle in wide mode.
  const wideDock = () => page.waitForFunction(() => {
    document.getElementById("workbench").style.setProperty("--dock-right", "480px");
    return document.querySelector(".panel-datasheet").getBoundingClientRect().width > 400 &&
      !document.querySelector(".panel-datasheet .docs-reader").hasAttribute("data-rail");
  }, null, {polling: 100});
  try {
    await S.savedViewsProject(page);

    // 1. Graduated default-on: commands register automatically, reader scripts stay cold until opened.
    await page.waitForFunction(() => WaffleKeymap.command("butter.datasheets.reader"));
    assert.equal(await page.evaluate(() => WafflePrefs.get("butter.datasheets")), true);
    const cmds = await S.commands(page, "butter.datasheets.");
    assert.ok(cmds.includes("butter.datasheets.reader") && cmds.includes("butter.datasheets.open-pdf"));
    assert.ok(!page.scripts.some(n => /^(datasheet-reader|datasheets|datasheet-worker-source)\.js$/.test(n)), "the reader stays cold until opened");

    // 2. Arg-only butter.datasheets.* commands stay out of Quick Search; reader/open-pdf appear.
    await page.keyboard.press("F1");
    const palette = page.locator("#palette[open]");
    await palette.waitFor();
    await palette.getByRole("combobox").fill(">Datasheet");
    await palette.locator(".nav-palette-label", {hasText: "Datasheet reader"}).waitFor();
    const paletteLabels = await palette.locator(".nav-palette-label").allTextContents();
    assert.ok(paletteLabels.includes("Datasheet reader"));
    assert.ok(paletteLabels.includes("Open datasheet PDF…"));
    assert.ok(!paletteLabels.includes("Extract datasheet text"), "arg-only commands are suppressed from Quick Search");
    await page.keyboard.press("Escape");

    // 3. Window › Panels › Datasheet opens and closes the docked panel.
    const windowMenu = page.locator('.menubar details[data-menu="window"]');
    await windowMenu.locator(":scope > summary").click();
    await windowMenu.locator("#sub-window-panels > .submenu-trigger").hover();
    const panelMenuItem = windowMenu.locator('#sub-window-panels [data-dock-target="datasheet"]');
    await panelMenuItem.waitFor();
    await panelMenuItem.click();
    const panel = page.locator(".panel-datasheet");
    await panel.locator(".ui-empty", {hasText:"No datasheets"}).waitFor();

    // 4. Open PDF…: becomes a project reference (1 Undo step) and opens at page 1.
    const steps = await page.evaluate(() => WaffleNavHost.undoSteps().history.length);
    const [chooser] = await Promise.all([page.waitForEvent("filechooser"), panel.getByRole("button", {name:"Open PDF…"}).click()]);
    await chooser.setFiles({name:"LMV321 datasheet.pdf", mimeType:"application/pdf", buffer:fixture(24, {outline: true, multiMatch: true})});
    await panel.locator(".docs-page img").first().waitFor();
    assert.equal(await page.evaluate(() => WaffleNavHost.undoSteps().history.length), steps + 1);
    assert.equal(await panel.locator(".docs-page").count(), 24);
    assert.ok(await panel.locator(".docs-page img").count() <= 8, "only pages near the view are drawn");

    // 5. Editable footer pager: "[ 1 ] / 24", jump via Enter, validation & Escape revert.
    const pager = panel.locator(".docs-foot .ui-pager");
    const pagerInput = pager.locator(".ui-pager-input");
    assert.equal(await pagerInput.inputValue(), "1");
    assert.equal(await pager.locator(".ui-pager-position").textContent(), "/ 24");
    assert.match(await panel.locator(".docs-foot .ui-status-line").textContent(), /24 pages · Local copy/);

    await pagerInput.fill("15");
    await pagerInput.press("Enter");
    await page.waitForFunction(() => document.querySelector(".panel-datasheet .docs-foot .ui-pager-input").value === "15");
    await pagerInput.fill("12");
    await pagerInput.evaluate(el => el.blur());
    await page.waitForFunction(() => document.querySelector(".panel-datasheet .docs-foot .ui-pager-input").value === "12");
    await pagerInput.fill("99");
    assert.equal(await pagerInput.getAttribute("aria-invalid"), "true");
    await pagerInput.evaluate(el => el.blur());
    assert.equal(await pagerInput.inputValue(), "12");
    await pagerInput.fill("15");
    await pagerInput.press("Enter");
    await pagerInput.fill("99");
    assert.equal(await pagerInput.getAttribute("aria-invalid"), "true");
    await pagerInput.press("Escape");
    assert.equal(await pagerInput.inputValue(), "15");
    assert.equal(await pagerInput.getAttribute("aria-invalid"), null);

    // Narrow dock (<= 340px and 256px min): toolbar wraps without clipping More, rail starts closed.
    for (const width of [null, "256px"]) {
      if (width) await page.evaluate(w => document.getElementById("workbench").style.setProperty("--dock-right", w), width);
      const fit = await panel.evaluate(() => {
        const p = document.querySelector(".panel-datasheet").getBoundingClientRect();
        const bar = document.querySelector(".panel-datasheet .ui-toolbar");
        const more = bar.querySelector('button[aria-haspopup="menu"]').getBoundingClientRect();
        return {overflow: bar.scrollWidth > bar.clientWidth + 1, clippedRight: more.right > p.right + 1};
      });
      assert.deepEqual(fit, {overflow: false, clippedRight: false}, "toolbar fits narrow dock width " + (width || "default"));
    }
    await page.evaluate(() => document.getElementById("workbench").style.removeProperty("--dock-right"));

    // Narrow dock (<= 340px): rail starts closed, #i-left opens .docs-rail.ui-drawer and closes on pick/Escape.
    const railToggle = panel.getByRole("button", {name:"Toggle pages and outline"});
    assert.equal(await panel.locator(".docs-reader").getAttribute("data-rail"), "closed");
    assert.equal(await railToggle.getAttribute("aria-pressed"), "false");
    await railToggle.click();
    assert.equal(await railToggle.getAttribute("aria-pressed"), "true");
    await panel.locator(".docs-strip .ui-thumb canvas[data-ready=true]").first().waitFor();
    await panel.locator('.docs-strip .ui-thumb[data-id="3"]').click();
    await page.waitForFunction(() => document.querySelector(".panel-datasheet .docs-foot .ui-pager-input").value === "3");
    await page.waitForFunction(() => document.querySelector(".panel-datasheet .docs-reader").getAttribute("data-rail") === "closed");
    await railToggle.click();
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => document.querySelector(".panel-datasheet .docs-reader").getAttribute("data-rail") === "closed");

    // Widen right dock > 340px: rail opens inline; step with pager/keyboard and outline tree.
    await page.evaluate(() => { document.getElementById("workbench").style.setProperty("--dock-right", "480px"); });
    await page.waitForFunction(() => !document.querySelector(".panel-datasheet .docs-reader").hasAttribute("data-rail"));

    await page.emulateMedia({reducedMotion:"no-preference"});
    await panel.locator('.docs-page[data-page="4"]').evaluate(node => {
      const scroll = node.scrollIntoView;
      node.scrollIntoView = options => { node.dataset.pagerScroll = options.behavior; scroll.call(node, options); };
    });
    await pager.getByRole("button", {name:"Next page"}).click();
    assert.equal(await panel.locator('.docs-page[data-page="4"]').getAttribute("data-pager-scroll"), "smooth");
    await page.emulateMedia({reducedMotion:"reduce"});
    await page.waitForFunction(() => document.querySelector(".panel-datasheet .docs-foot .ui-pager-input").value === "4");
    await panel.locator(".docs-pages").focus();
    await page.keyboard.press("End");
    await page.waitForFunction(() => document.querySelector(".panel-datasheet .docs-foot .ui-pager-input").value === "24");
    assert.equal(await panel.locator('.docs-strip .ui-thumb[aria-current=true]').getAttribute("data-id"), "24");
    await panel.locator('.docs-strip .ui-thumb[data-id="3"]').click();
    await page.waitForFunction(() => document.querySelector(".panel-datasheet .docs-foot .ui-pager-input").value === "3");

    // 6. Left rail: Outline tab with expandable tree & keyboard nav, plus toggle.
    await panel.getByRole("tab", {name:"Outline"}).click();
    const outlineTree = panel.locator('.docs-outline [role="tree"]');
    await outlineTree.waitFor();
    await outlineTree.locator('[role="treeitem"]', {hasText:"Overview"}).click();
    await page.waitForFunction(() => document.querySelector(".panel-datasheet .docs-foot .ui-pager-input").value === "1");
    await outlineTree.locator('[role="treeitem"]', {hasText:"Overview"}).focus();
    await page.keyboard.press("ArrowRight");
    await outlineTree.locator('[role="treeitem"]', {hasText:"Ratings"}).waitFor();
    await outlineTree.locator('[role="treeitem"]', {hasText:"Ratings"}).click();
    await page.waitForFunction(() => document.querySelector(".panel-datasheet .docs-foot .ui-pager-input").value === "2");
    await panel.getByRole("tab", {name:"Pages"}).click();

    // Toggle rail off and back on.
    await railToggle.click();
    assert.equal(await railToggle.getAttribute("aria-pressed"), "false");
    assert.equal(await panel.locator(".docs-reader").getAttribute("data-rail"), "closed");
    await railToggle.click();
    assert.equal(await railToggle.getAttribute("aria-pressed"), "true");
    await panel.locator('.docs-strip .ui-thumb[data-id="3"]').click();
    await page.waitForFunction(() => document.querySelector(".panel-datasheet .docs-foot .ui-pager-input").value === "3");

    // 7. True-scale Zoom (100% = 320 * 96/72 = 427px), Fit page, panel-wide Mod+=/Mod+-/Mod+0, Ctrl+Wheel & Pan.
    await panel.locator('.docs-page[data-page="3"] img').waitFor();
    await panel.getByRole("combobox", {name:"Zoom"}).selectOption("1");
    await page.waitForFunction(() => Math.round(document.querySelector('.panel-datasheet .docs-page[data-page="3"]').getBoundingClientRect().width) === Math.round(320 * 96 / 72));
    await panel.getByRole("combobox", {name:"Zoom"}).selectOption("fit-page");
    await panel.getByRole("combobox", {name:"Zoom"}).selectOption("2");
    const zoomCheck = await panel.evaluate(() => {
      const pages = document.querySelector(".panel-datasheet .docs-pages");
      const p3 = pages.querySelector('.docs-page[data-page="3"]');
      return {
        cursor: getComputedStyle(pages).cursor,
        scrollLeft: pages.scrollLeft,
        pageW: Math.round(p3.getBoundingClientRect().width),
        clippedLeft: p3.getBoundingClientRect().left < pages.getBoundingClientRect().left && pages.scrollLeft === 0
      };
    });
    assert.notEqual(zoomCheck.cursor, "grab");
    assert.equal(zoomCheck.pageW, Math.round(320 * 96 / 72 * 2));
    assert.equal(zoomCheck.clippedLeft, false, "zoomed page does not clip on the left");

    // Drag-to-pan on overflowed .docs-pages (no cursor:grab).
    const pagesBox = await panel.locator(".docs-pages").boundingBox();
    const beforePan = await panel.locator(".docs-pages").evaluate(el => ({l: el.scrollLeft, t: el.scrollTop}));
    await page.mouse.move(pagesBox.x + pagesBox.width / 2, pagesBox.y + pagesBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(pagesBox.x + pagesBox.width / 2 - 40, pagesBox.y + pagesBox.height / 2 - 30, {steps: 4});
    await page.mouse.up();
    const afterPan = await panel.locator(".docs-pages").evaluate(el => ({l: el.scrollLeft, t: el.scrollTop}));
    assert.ok(afterPan.l !== beforePan.l || afterPan.t !== beforePan.t, "drag-to-pan scrolls overflowed pages");

    // Panel-wide Mod+- / Mod+= / Mod+0 and Ctrl+Wheel zoom.
    await panel.getByRole("button", {name:"Find in datasheet", exact:true}).focus();
    const mod = process.platform === "darwin" ? "Meta" : "Control";
    await page.keyboard.press(`${mod}+0`);
    assert.equal(await panel.getByRole("combobox", {name:"Zoom"}).inputValue(), "fit");
    await page.keyboard.press(`${mod}+Equal`);
    const zoomedUp = Number(await panel.getByRole("combobox", {name:"Zoom"}).inputValue());
    assert.ok(zoomedUp > 0);
    await page.keyboard.press(`${mod}+Minus`);
    const zoomedDown = Number(await panel.getByRole("combobox", {name:"Zoom"}).inputValue());
    assert.ok(zoomedDown < zoomedUp, "Mod+- zooms out panel-wide");
    await panel.locator(".docs-pages").dispatchEvent("wheel", {deltaY: -120, ctrlKey: true, clientX: pagesBox.x + 80, clientY: pagesBox.y + 80});
    await page.waitForFunction(() => !!document.querySelector('.panel-datasheet .docs-zoom option[data-custom-zoom="true"]'));
    await page.keyboard.press(`${mod}+0`);

    // 8. Multi-match Find, highlights, and collapsible match list (with arrow-key navigation + Escape).
    await panel.getByRole("button", {name:"Find in datasheet", exact:true}).click();
    await panel.getByRole("searchbox").fill("VREF");
    await page.waitForFunction(() => document.querySelector(".panel-datasheet .docs-find .ui-search-count")?.textContent === "1 / 2");
    assert.equal(await panel.locator(".docs-match-rect").count(), 2);
    assert.equal(await panel.locator('.docs-match-rect[data-current="true"]').count(), 1);
    await panel.getByRole("searchbox").press("Enter");
    await page.waitForFunction(() => document.querySelector(".panel-datasheet .docs-find .ui-search-count")?.textContent === "2 / 2");
    await panel.locator(".docs-find").getByRole("button", {name:"List"}).click();
    await panel.locator(".docs-find-list [role=option]").first().waitFor();
    assert.equal(await panel.locator(".docs-find-list [role=option]").count(), 2);
    await panel.locator('.docs-find-list [role="option"][tabindex="0"]').focus();
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => document.querySelector(".panel-datasheet .docs-find .ui-search-count")?.textContent === "1 / 2");

    // Clear search & close find bar (also Escape from find list).
    await panel.locator('.docs-find-list [role="option"][tabindex="0"]').focus();
    await page.keyboard.press("Escape");
    await panel.locator(".docs-find").waitFor({state: "hidden"});
    await panel.getByRole("button", {name:"Find in datasheet", exact:true}).click();
    await panel.getByRole("searchbox").fill("");
    await panel.getByRole("searchbox").press("Escape");
    await panel.locator(".docs-pages").press("Home");
    await panel.locator('.docs-page[data-page="1"] img').waitFor();

    // 9. More › Extract pin table from this page… works (uses region: [0,0,1000000,1000000]).
    await panel.getByRole("button", {name:"More"}).click();
    await page.getByRole("menuitem", {name:"Extract pin table from this page…"}).click();
    const wizPaste = page.locator("dialog[open] .sw-paste");
    await wizPaste.waitFor();
    assert.match(await wizPaste.inputValue(), /VCC/);
    await page.keyboard.press("Escape");
    await wizPaste.waitFor({state:"detached"});

    // 10. Snip state machine: Escape while armed disarms; drag shows card in .docs-viewport; Escape disarms;
    // Place on sheet + Open source page N unified reopen flow!
    const snipBtn = panel.getByRole("button", {name:"Snip"});
    await snipBtn.click();
    assert.equal(await snipBtn.getAttribute("aria-pressed"), "true");
    await page.keyboard.press("Escape");
    assert.equal(await snipBtn.getAttribute("aria-pressed"), "false");

    // Escape outside the reader reaches its own target while Snip is armed (the canvas and dialogs keep
    // their Escape), and bringing another dock tab to the front disarms Snip.
    await snipBtn.click();
    assert.equal(await snipBtn.getAttribute("aria-pressed"), "true");
    assert.ok(await page.evaluate(() => {
      const probe = Object.assign(document.createElement("input"), {id: "outside-escape-probe"});
      document.body.append(probe);
      probe.addEventListener("keydown", e => { if (e.key === "Escape") probe.dataset.escape = e.defaultPrevented ? "blocked" : "reached"; });
      probe.focus();
      return document.activeElement === probe;
    }));
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(() => document.getElementById("outside-escape-probe").dataset.escape), "reached");
    assert.equal(await snipBtn.getAttribute("aria-pressed"), "true", "Escape outside the reader leaves Snip armed");
    await page.evaluate(() => document.getElementById("outside-escape-probe").remove());
    await page.evaluate(() => WaffleDock.reveal("properties"));
    await panel.waitFor({state:"hidden"});
    await page.waitForFunction(() => !document.querySelector(".panel-datasheet .docs-pages")?.dataset.snip);
    await page.evaluate(() => WaffleDock.reveal("datasheet"));
    await panel.waitFor();
    await wideDock();
    // Back to the first page once the width relayout (which keeps the view's centre in place) has settled:
    // the snip drags below start there. Require three steady polls in a row.
    await page.evaluate(() => { globalThis.__datasheetSteady = 0; });
    await page.waitForFunction(() => {
      const pages = document.querySelector(".panel-datasheet .docs-pages"), first = pages.querySelector('.docs-page[data-page="1"]');
      const top = Math.abs(first.getBoundingClientRect().top - pages.getBoundingClientRect().top) < 40;
      if (!top) pages.scrollTop = 0;
      globalThis.__datasheetSteady = top && first.querySelector("img") ? globalThis.__datasheetSteady + 1 : 0;
      return globalThis.__datasheetSteady >= 3;
    }, null, {polling: 200});
    assert.equal(await snipBtn.getAttribute("aria-pressed"), "false", "hiding the reader behind a dock tab disarms Snip");

    const dragSnip = async () => {
      await snipBtn.click();
      const box = await page.evaluate(() => {
        const v = document.querySelector(".panel-datasheet .docs-pages").getBoundingClientRect();
        const p = [...document.querySelectorAll(".panel-datasheet .docs-page")].find(n => { const r = n.getBoundingClientRect(); return r.top >= v.top - 2 && r.top < v.bottom - 80 && n.querySelector("img"); });
        const r = p.getBoundingClientRect(); return {x:r.x, y:r.y, w:r.width, h:r.height};
      });
      await page.mouse.move(box.x + 12, box.y + 10); await page.mouse.down();
      await page.mouse.move(box.x + box.w * .7, box.y + box.h * .35, {steps:5}); await page.mouse.up();
    };

    await dragSnip();
    // The snip is a popover titled Snip with its × and no Cancel; Save PNG…, Copy text and Extract pins… are in its More menu.
    const card = panel.locator(".docs-viewport > .ui-popover");
    assert.equal(await card.getAttribute("role"), "dialog");
    await card.getByRole("heading", {name:"Snip", exact:true}).waitFor();
    await card.locator("canvas:not(.ui-skeleton)").waitFor();
    assert.match(await card.textContent(), /Page \d+ · \d+ × \d+ mm/);
    await card.getByRole("button", {name:"Place on sheet"}).waitFor();
    assert.equal(await card.getByRole("button", {name:"Cancel"}).count(), 0, "a popover has no Cancel");
    assert.deepEqual(await card.locator(".ui-split-foot-end > button").allTextContents(), ["Send to agent", "Copy PNG", "Place on sheet"], "the primary ends the footer");
    await card.getByRole("button", {name:"More snip actions"}).click();
    for (const name of ["Save PNG…", "Copy text", "Extract pins…"]) assert.equal(await page.getByRole("menuitem", {name, exact:true}).isEnabled(), true, name + " is in the More menu");
    await page.keyboard.press("Escape");
    await page.getByRole("menuitem", {name:"Copy text", exact:true}).waitFor({state:"detached"});
    assert.equal(await card.count(), 1, "Escape closes the More menu first and keeps the snip");
    await page.keyboard.press("Escape");
    await card.waitFor({state:"detached"});
    assert.equal(await snipBtn.getAttribute("aria-pressed"), "false", "Escape disarms snip");

    // Place on sheet on a mocked editable folder-project schematic, then reopen source page N!
    await page.evaluate(async () => {
      const h = WaffleNavHost, d = h.doc();
      const assets = new Map();
      let seq = 0;
      const sha = async bytes => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), b => b.toString(16).padStart(2, "0")).join("");
      const session = {
        grant: "g1", readOnly: false, canEdit: () => true,
        async readAsset({assetRef, assetToken}) {
          const rec = assets.get(assetToken) || [...assets.values()].find(a => a.assetRef.sha256 === assetRef?.sha256);
          return {bytes: rec.bytes, assetRef: rec.assetRef};
        },
        stageAttachment() {},
        async releaseAsset() {}
      };
      h.folderProject = () => session;
      h.pickPoint = async () => [20, 20];
      globalThis.WaffleHost = {
        ...globalThis.WaffleHost,
        async notebookTransfer({ownerId, file}) {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const assetRef = {sha256: await sha(bytes), byteLength: bytes.length, mediaType: file.type || "application/pdf"};
          const assetToken = "tok-" + (++seq);
          assets.set(assetToken, {bytes, assetRef});
          return {ownerId, assetRef, assetToken, name: file.name};
        },
        async notebookClip({ownerId, assetRef, assetToken, page, region, side}) {
          const src = assets.get(assetToken).bytes;
          const engine = await WaffleLazy.need("WaffleDatasheets");
          const reader = await engine.createReaderFromBytes(src);
          try {
            const r = await reader.snip({page, region, side});
            const clipRef = {sha256: await sha(r.png), byteLength: r.png.length, mediaType: "image/png"};
            const tok = "clip-" + (++seq);
            assets.set(tok, {bytes: r.png, assetRef: clipRef});
            return {ownerId, assetRef: clipRef, assetToken: tok, width: r.width, height: r.height};
          } finally { reader.close(); }
        }
      };
    });
    await dragSnip();
    await card.getByRole("button", {name:"Place on sheet"}).waitFor();
    await page.waitForFunction(() => !document.querySelector(".docs-viewport > .ui-popover button[data-variant=primary]")?.disabled);
    await card.getByRole("button", {name:"Place on sheet"}).click();
    await card.waitFor({state:"detached"});
    await page.waitForFunction(() => WaffleNavHost.doc().items.some(i => i.kind === "image" && i.clip?.page === 1));
    await page.evaluate(async () => {
      const h = WaffleNavHost, img = h.doc().items.find(i => i.kind === "image" && i.clip);
      const ui = await WaffleLazy.need("WaffleNotebookImageUI");
      void ui.edit(img, h);
    });
    const openSrcBtn = page.locator("dialog[open]").getByRole("button", {name:"Open source page 1"});
    await openSrcBtn.waitFor();
    await openSrcBtn.click();
    await panel.locator(".docs-clip-flash").waitFor();

    // 11. Part integration: #inspector shows Datasheet row, More › Assign to part links it.
    const partInfo = await page.evaluate(() => {
      const h = WaffleNavHost, d = h.doc(), part = d.items.find(i => i.kind === "part");
      if (!part) return null;
      h.select([part.id], part.id);
      return {id: part.id, ref: part.ref};
    });
    if (partInfo) {
      const dsRow = page.locator('#inspector [data-butter-datasheet]');
      await dsRow.waitFor();
      await dsRow.getByRole("button", {name:"Assign…"}).waitFor();
      await panel.getByRole("button", {name:"More"}).click();
      await page.getByRole("menuitem", {name:"Assign to " + partInfo.ref}).click();
      await dsRow.getByRole("button", {name:/LMV321/}).waitFor();
    }

    // 12. Drop PDF onto .panel-datasheet, schematic, and PCB out of the box (butter.drop is graduated).
    await page.waitForFunction(() => globalThis.WaffleDropEditor);
    const cdp = await page.context().newCDPSession(page);
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "waffle-drop-pdf-"));
    try {
      const pdfA = path.join(tmpDir, "DroppedReader.pdf"), pdfB = path.join(tmpDir, "DroppedSheet.pdf"), pdfC = path.join(tmpDir, "DroppedBoard.pdf");
      fs.writeFileSync(pdfA, fixture(4));
      fs.writeFileSync(pdfB, fixture(5));
      fs.writeFileSync(pdfC, fixture(3));
      const dropAt = async (box, file, checkHover) => {
        const pt = {x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2)};
        await cdp.send("Input.dispatchDragEvent", {type: "dragEnter", ...pt, data: {items: [], files: [file], dragOperationsMask: 1}});
        await cdp.send("Input.dispatchDragEvent", {type: "dragOver", ...pt, data: {items: [], files: [file], dragOperationsMask: 1}});
        if (checkHover) await checkHover();
        await cdp.send("Input.dispatchDragEvent", {type: "drop", ...pt, data: {items: [], files: [file], dragOperationsMask: 1}});
      };
      // An open Find query re-runs on each newly opened document.
      const findCount = () => page.evaluate(() => document.querySelector(".panel-datasheet .docs-find .ui-search-count")?.textContent);
      await panel.getByRole("button", {name:"Find in datasheet", exact:true}).click();
      await panel.getByRole("searchbox").fill("Datasheet page");
      await page.waitForFunction(() => document.querySelector(".panel-datasheet .docs-find .ui-search-count")?.textContent === "1 / 23");
      await dropAt(await panel.boundingBox(), pdfA, () => page.waitForFunction(() => document.querySelector(".panel-datasheet")?.dataset.drop === "over"));
      await page.waitForFunction(() => WaffleDatasheetReader.current()?.pages === 4 &&
        document.querySelector("#datasheet-heading")?.textContent === "DroppedReader");
      await page.waitForFunction(() => document.querySelector(".panel-datasheet .docs-find .ui-search-count")?.textContent === "1 / 3");
      assert.equal(await panel.getByRole("searchbox").inputValue(), "Datasheet page");
      await dropAt(await page.locator("#canvas").boundingBox(), pdfB);
      await page.waitForFunction(() => WaffleDatasheetReader.current()?.pages === 5 &&
        document.querySelector("#datasheet-heading")?.textContent === "DroppedSheet");
      await page.waitForFunction(() => document.querySelector(".panel-datasheet .docs-find .ui-search-count")?.textContent === "1 / 4", null, {timeout: 5000})
        .catch(async e => { throw Error("find did not re-run on the dropped sheet: " + await findCount() + "\n" + e.message); });
      // Also works when viewing a PCB layout.
      const prevDocId = await page.evaluate(async () => {
        const H = WaffleNavHost, prev = H.currentId();
        const pcb = H.project().documents.find(d => d.kind === "pcb");
        if (pcb) await H.selectDocument(pcb.id);
        return prev;
      });
      await dropAt(await page.locator("#canvas").boundingBox(), pdfC);
      await page.waitForFunction(() => WaffleDatasheetReader.current()?.pages === 3 &&
        document.querySelector("#datasheet-heading")?.textContent === "DroppedBoard");
      await page.evaluate(id => WaffleNavHost.selectDocument(id), prevDocId);
      await panel.getByRole("button", {name:"Find in datasheet", exact:true}).click();
      await panel.locator(".docs-find").waitFor({state: "hidden"});
    } finally { fs.rmSync(tmpDir, {recursive: true, force: true}); }

    // 13. Project list & missing source.
    await page.evaluate(() => WaffleNavHost.project().datasheets.push({id:"018cc251-f400-7000-8000-0000000000ee", sha256:"0".repeat(63) + "1",
      byteLength:4096, title:"TPS7A20 regulator", version:"C", sourceURL:"https://www.ti.com/lit/ds/symlink/tps7a20.pdf"}));
    await panel.getByRole("button", {name:"More"}).click();
    await page.getByRole("menuitem", {name:"Show all datasheets"}).click();
    await panel.locator(".ui-row", {hasText:"LMV321 datasheet"}).waitFor();
    await panel.locator(".ui-row", {hasText:"TPS7A20"}).click();
    await panel.locator(".ui-notice", {hasText:"Not on this computer"}).waitFor();
    await panel.getByRole("button", {name:"Select PDF…"}).waitFor();
    await panel.getByRole("button", {name:"Download"}).waitFor();

    // With no document open, Mod+F does not open a Find row over the library list.
    await panel.getByRole("button", {name:"All datasheets"}).click();
    await panel.locator(".ui-row", {hasText:"LMV321 datasheet"}).focus();
    await page.keyboard.press("ControlOrMeta+f");
    assert.equal(await panel.locator(".docs-find").isHidden(), true, "Mod+F is a no-op without a document");

    // Close and reopen in a wide dock: the rail keeps its remembered open state.
    // The toolbar is hidden over the library list, so read the rail toggle's state from the DOM.
    const railPressed = () => page.evaluate(() => document.querySelector('.panel-datasheet button[aria-label="Toggle pages and outline"]').getAttribute("aria-pressed"));
    await wideDock();
    assert.equal(await railPressed(), "true");
    await page.evaluate(() => WaffleNavHost.act("butter.datasheets.reader"));
    await panel.waitFor({state:"hidden"});
    await page.evaluate(() => WaffleNavHost.act("butter.datasheets.reader"));
    await panel.waitFor();
    await wideDock();
    assert.equal(await railPressed(), "true", "reopening keeps the wide rail open");

    // 14. Explicit false opt-out turns off datasheets cleanly.
    await page.evaluate(() => WafflePrefs.set("butter.datasheets", false));
    await panel.waitFor({state:"hidden"});
    assert.equal(await page.locator('#sub-window-panels [data-dock-target="datasheet"]:not([hidden])').count(), 0);
    assert.equal(await page.locator('#inspector [data-butter-datasheet]').count(), 0);
    assert.deepEqual(await S.commands(page, "butter.datasheets."), []);

    // 15. Opting back in restores Window › Panels › Datasheet, and clicking it opens the panel.
    await page.evaluate(() => WafflePrefs.set("butter.datasheets", true));
    await page.waitForFunction(() => WaffleKeymap.command("butter.datasheets.reader"));
    await windowMenu.locator(":scope > summary").click();
    await windowMenu.locator("#sub-window-panels > .submenu-trigger").hover();
    await panelMenuItem.waitFor();
    await panelMenuItem.click();
    await panel.waitFor();
    await panel.locator(".ui-row", {hasText:"LMV321 datasheet"}).waitFor();
    await panel.locator(".ui-row", {hasText:"LMV321 datasheet"}).click();
    await panel.locator(".docs-page img").first().waitFor();
    // An already chosen file may finish reading after a same-ID project takes this window.
    assert.deepEqual(await page.evaluate(async bytes => {
      const h = WaffleNavHost, before = h.project(), next = structuredClone(before), count = before.datasheets.length;
      let picker, resume;
      const click = HTMLInputElement.prototype.click;
      HTMLInputElement.prototype.click = function () { picker = this; };
      try { await WaffleDatasheetReader.choose(); }
      finally { HTMLInputElement.prototype.click = click; }
      Object.defineProperty(picker, "files", {value:[{name:"Delayed.pdf", arrayBuffer: () => new Promise(resolve => { resume = resolve; })}]});
      const read = picker.onchange();
      if (!await h.replaceProject(next, {force:true, copy:true})) throw Error("Project replacement failed");
      resume(Uint8Array.from(bytes).buffer);
      await read;
      return [before.datasheets.length - count, h.project().datasheets.length - count, WaffleDatasheetReader.current()];
    }, [...fixture(2)]), [0, 0, null]);
    assert.deepEqual(page.errors, []);
    console.log("PASS datasheet reader: graduated default-on, Window › Panels, editable pager, outline, zoom/pan, multi-match find, snip Place on sheet & reopen, pin-table, part integration, opt-out and back in");
  } finally { await page.close(); }
};

if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  (async () => {
    const browser = await chromium.launch({...(process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"}), args:["--allow-file-access-from-files"]});
    try { await module.exports(browser); } finally { await browser.close(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
