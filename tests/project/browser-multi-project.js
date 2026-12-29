"use strict";
// Multi-project support in one window (issue #239):
//  1. New Project, Start page templates, Try the demo and Open here add projects to the same window
//     without prompting to close or save the open project.
//  2. The Projects panel lists every open project with independent trees, warning dirty indicators,
//     per-project tree labels, roving keyboard navigation (ArrowLeft/ArrowRight collapse/expand
//     without activating), focus-projects, chevron collapse, and + / ⋯ / context menus on inactive projects.
//  3. Switching projects isolates document tabs (including hidden tabs across shared doc IDs),
//     undo/redo history, dirty state, selection, split view pane order, and Quick Open search index.
//  4. Parked foreign imports retain their draft/session across switches and are not offered as crashed drafts.
//  5. Closing a clean or dirty inactive project via Don't Save keeps the active project; Cancel leaves
//     everything untouched; stale IDs fail safely; closing Project 1 of 2 releases it for GC; closing
//     the last project returns to the empty starter and Start page.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), {pathToFileURL} = require("node:url");
const url = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;
const kicad = fs.readFileSync(path.join(__dirname, "../fixtures/import/demo.kicad_pcb"), "utf8");

// Same saved project and item IDs in independent tabs. Finish a delayed
// schematic field edit only in the document that requested it.
async function delayedCommands(browser) {
  const page = await browser.newPage({reducedMotion:"reduce"});
  try {
    await page.goto(url);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => WaffleNavHost.doc().kind === "pcb");
    const result = await page.evaluate(async () => {
      const h = WaffleNavHost, lazy = WaffleLazy, place = await lazy.need("WaffleSchPlace");
      const original = h.activeProjectId(), [sheet, board] = h.project().documents;
      const copy = () => h.openProject(Waffle.clone(h.project()), {copy:true, dirty:false, forceNewSlot:true});
      // Both calls can finish their last readiness pass before either commits.
      const opens = await Promise.all([copy(), copy()]);
      const second = h.activeProjectId();
      WafflePrefs.set("butter.query", true);
      await lazy.need("WaffleButterEditor");
      const ui = await lazy.need("WaffleIntelUI");
      await ui.kit();
      const rename = name => h.edit(() => { h.project().name = name; }, "Rename", [{fields:["name"]}]);
      rename("Second");
      const revision = h.revision(), slot = document.createElement("div");
      document.body.append(slot);
      ui.receipt(slot, {count:1,revision});
      await h.activateProject(original);
      rename("First");
      const sameRevision = h.revision() === revision;
      slot.querySelector("button").click();
      await Promise.resolve();
      const name = h.project().name;
      await h.activateProject(second);
      slot.querySelector("button").click();
      await Promise.resolve();
      const undone = h.project().name;
      slot.remove();
      const part = d => d.items.find(i => i.ref === "R1");
      async function move(switchProject) {
        await h.activateProject(original, {docId:sheet.id});
        const item = part(h.doc()), x = item.x;
        let resume;
        const delayed = new Promise(resolve => { resume = resolve; });
        globalThis.WaffleSchPlace = undefined;
        globalThis.WaffleLazy = {...lazy, need:(name, opts) => name === "WaffleSchPlace" ? delayed : lazy.need(name, opts)};
        try {
          const edit = h.setField([item], "x", x + 10);
          if (switchProject) await h.activateProject(second, {docId:sheet.id});
          globalThis.WaffleSchPlace = place;
          resume(place);
          await edit;
          return part(h.doc()).x - x;
        } finally {
          globalThis.WaffleLazy = lazy;
          globalThis.WaffleSchPlace = place;
        }
      }
      const moved = [await move(true), await move(false)];
      const split = {direction:"right", secondary:board.id, ratio:.5};
      const pending = h.applyWorkspaceSplit(sheet.id, split);
      h.selectDocument(board.id);
      await pending;
      const stale = h.panes().length;
      await h.applyWorkspaceSplit(sheet.id, split);
      return {opens, sameRevision, name, undone, moved, stale, panes:h.panes().length};
    });
    assert.deepEqual(result, {opens:[true,false], sameRevision:true, name:"First", undone:"Sensor interface", moved:[0,10], stale:1, panes:2});

    // A scoped palette row must not pull the user back to its sheet after the panel loads.
    assert.deepEqual(await page.evaluate(async () => {
      const h = WaffleNavHost, [sheet, board] = h.project().documents;
      const query = () => WaffleIntelUI.queryRows("IsComponent", null, {documentId:sheet.id})[0].run();
      const loading = query();
      await h.selectDocument(board.id);
      const cancelled = await loading === null && h.doc() === board;
      await h.selectDocument(sheet.id);
      return [cancelled, !!(await query())?.open];
    }), [true,true]);

    // The row closes What's New before dispatching its command on the next turn.
    assert.deepEqual(await page.evaluate(async () => {
      const h = WaffleNavHost, news = await WaffleLazy.need("WaffleWhatsNew"), calls = [];
      const host = {...h, act:action => calls.push(action)}, phases = [];
      for (const change of [true,false]) {
        await news.open(host);
        [...document.querySelectorAll(".whats-new-go")].find(row => row.textContent.includes("Via stitching and fencing")).click();
        if (change) await h.selectDocument(h.project().documents[1].id);
        await new Promise(resolve => setTimeout(resolve, 0));
        phases.push(calls.splice(0));
      }
      return phases;
    }), [[], ["fence-selected"]]);
  } finally { await page.close(); }
}

module.exports = async function multiProject(browser) {
  await delayedCommands(browser);
  const page = await browser.newPage({viewport: {width: 1400, height: 900}, reducedMotion: "reduce"});
  const errors = []; page.on("pageerror", e => errors.push(e.message)); page.setDefaultTimeout(15000);
  try {
    await page.goto(url);
    // 1. Open Demo from Start page (replaces the untouched empty starter -> 1 open project).
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText: "Sensor board"}).waitFor();
    assert.deepEqual(await page.evaluate(() => WaffleNavHost.projects().map(p => [p.name, p.active, p.dirty])),
      [["Sensor interface", true, false]]);

    // Edit Sensor interface so it is dirty and has undo history, and select an item on its board.
    await page.evaluate(() => {
      const part = WaffleNavHost.doc().items.find(i => i.kind === "part");
      if (part) WaffleNavHost.select([part.id], part.id);
      WaffleNavHost.edit(() => { WaffleNavHost.doc().name = "Sensor board rev B"; }, "Rename board");
    });
    const sensorSel = await page.evaluate(() => WaffleNavHost.selection());
    assert.ok(sensorSel.length > 0, "Sensor interface has a non-empty selection before switching");
    assert.equal(await page.evaluate(() => WaffleNavHost.isDirty()), true);

    // 2. File -> New Project must NOT prompt to save/close Sensor interface.
    await page.evaluate(() => WaffleNavHost.act("new"));
    const newDlg = page.getByRole("dialog", {name: "New project", exact: true});
    await newDlg.getByRole("textbox").fill("Power supply");
    await newDlg.getByRole("button", {name: "Create", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.project().name === "Power supply");
    assert.equal(await page.locator("dialog[open]").count(), 0, "New Project opens alongside without a close/save prompt");

    assert.deepEqual(await page.evaluate(() => WaffleNavHost.projects().map(p => [p.name, p.active, p.dirty])),
      [["Sensor interface", false, true], ["Power supply", true, true]],
      "both Sensor interface (dirty, inactive) and Power supply (active) are open");
    assert.equal(await page.locator(".panel-projects .project-entry").count(), 2);
    assert.equal(await page.locator('.project-entry[data-active="false"] .project-dirty-dot[data-tone="warning"]').count(), 1,
      "dirty inactive project shows its warning unsaved dot in multi-project view");
    // Hovering the dirty dot inside <summary> should surface its tooltip ("Unsaved changes").
    const dirtyDot = page.locator('.project-entry[data-active="false"] .project-dirty-dot');
    await dirtyDot.hover();
    await page.locator("#waffle-tooltip", {hasText: "Unsaved changes"}).waitFor({state: "visible"});
    await page.mouse.move(3, 3);
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll(".project-documents")].map(el => el.getAttribute("aria-label"))),
      ["Sensor interface documents", "Power supply documents"],
      "each project tree has a distinct accessible name");

    // Stale ID safety: unknown target ID must not fall back to active project.
    assert.deepEqual(await page.evaluate(() => ({
      closed: WaffleNavHost.closeProjectEntry("nonexistent-project-id"),
      info: WaffleNavHost.projectEntryInfo("nonexistent-project-id"),
      count: WaffleNavHost.projects().length
    })), {closed: false, info: null, count: 2}, "unknown project ID fails safely without closing active project");

    // 3. Keyboard nav: ArrowLeft/ArrowRight on an inactive project's <summary> collapses/expands WITHOUT activating.
    const sensorSummary = page.locator(".project-entry").first().locator(".project-tree > summary");
    await sensorSummary.focus();
    await page.keyboard.press("ArrowLeft");
    assert.equal(await page.locator(".project-entry").first().locator(".project-tree").evaluate(d => d.open), false,
      "ArrowLeft collapses inactive project tree");
    assert.equal(await page.evaluate(() => WaffleNavHost.project().name), "Power supply",
      "ArrowLeft on inactive summary does not switch active project");
    // focus-projects while Project 1 is collapsed must focus a reachable item in active Project 2.
    await page.evaluate(async () => { await WaffleLazy.need("WaffleVSKeys"); document.body.focus(); WaffleNavHost.act("focus-projects"); });
    assert.equal(await page.evaluate(() => !!document.activeElement?.closest('.project-entry[data-active="true"]')), true,
      "focus-projects focuses active project even when inactive Project 1 is collapsed");
    await sensorSummary.focus();
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.locator(".project-entry").first().locator(".project-tree").evaluate(d => d.open), true,
      "ArrowRight expands inactive project tree without activating");
    assert.equal(await page.evaluate(() => WaffleNavHost.project().name), "Power supply");

    // 4. Start page template and Try the demo must NOT prompt to close open projects.
    await page.evaluate(() => WaffleNavHost.act("start-page"));
    const home = page.locator("dialog.sp-dialog[open]");
    await home.waitFor();
    await home.locator(".sp-card").first().click();
    await home.waitFor({state: "hidden"});
    assert.equal(await page.evaluate(() => WaffleNavHost.projects().length), 3, "Start page template adds a third project");

    await page.evaluate(() => WaffleNavHost.act("start-page"));
    await home.waitFor();
    await home.locator("[data-start-action=demo]").click();
    await home.waitFor({state: "hidden"});
    assert.equal(await page.evaluate(() => WaffleNavHost.projects().length), 4, "Try the demo adds a fourth project");
    // The click leaves the document strip to the next frame: draw the views now.
    await page.evaluate(() => WaffleNavHost.flushChrome());

    // 5. Hidden-tab isolation across projects sharing identical document IDs (two Demos):
    // Close Schematic tab in Demo #2, switch to Demo #1, verify Schematic tab is NOT hidden in Demo #1.
    const demo2SchId = await page.evaluate(() => WaffleNavHost.project().documents.find(d => d.kind === "schematic")?.id);
    assert.ok(demo2SchId);
    await page.evaluate(id => WaffleVSKeys.hide([id]), demo2SchId);
    assert.equal(await page.evaluate(id => document.querySelector(`#document-tabs [data-tab="${id}"]`)?.hidden, demo2SchId), true);

    // 6. Chevron collapse vs title click, isolated undo/redo, selection, and split view preservation.
    const powerEntry = page.locator(".project-entry").filter({hasText: "Power supply"});
    await powerEntry.locator(".project-tree > summary").scrollIntoViewIfNeeded();
    const chevBox = await powerEntry.locator(".project-tree > summary .tree-chevron").boundingBox();
    await page.mouse.click(chevBox.x + chevBox.width / 2, chevBox.y + chevBox.height / 2);
    await page.waitForFunction(() => !document.querySelectorAll(".project-entry")[1]?.querySelector(".project-tree")?.open);
    assert.equal(await page.evaluate(() => WaffleNavHost.project().name), "Sensor interface", "chevron collapse does not switch active project");

    const titleBox = await powerEntry.locator(".project-tree > summary .tree-label").boundingBox();
    await page.mouse.click(titleBox.x + titleBox.width / 2, titleBox.y + titleBox.height / 2);
    await page.waitForFunction(() => WaffleNavHost.project().name === "Power supply");
    await page.waitForFunction(() => !!document.querySelectorAll(".project-entry")[1]?.querySelector(".project-tree")?.open);

    await page.evaluate(() => {
      WaffleNavHost.edit(() => { WaffleNavHost.doc().name = "Power sheet 1"; }, "Rename power sheet");
    });
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().name), "Power sheet 1");

    // Click a document row inside the first (inactive) Sensor interface project to switch directly to that doc.
    const sensorEntry = page.locator(".project-entry").first();
    await sensorEntry.locator(".project-documents .doc-row", {hasText: "Sensor board rev B"}).click();
    await page.waitForFunction(() => WaffleNavHost.project().name === "Sensor interface" && WaffleNavHost.doc().name === "Sensor board rev B");
    assert.equal(await page.evaluate(() => WaffleNavHost.isDirty()), true, "Sensor interface preserved its dirty state");
    assert.deepEqual(await page.evaluate(() => WaffleNavHost.selection()), sensorSel, "Sensor interface preserved its selection");
    // Verify Demo #1's schematic tab is visible (not leaked from Demo #2's closed tab).
    await page.waitForFunction(id => !document.querySelector(`#document-tabs [data-tab="${id}"]`)?.hidden, demo2SchId);

    // Open split view in Sensor interface (panes[0]=board, panes[1]=schematic, focus panes[1]), switch away & back.
    await page.evaluate(async schId => {
      await WaffleNavHost.openSplit("right", schId, {focus: true});
    }, demo2SchId);
    const splitBefore = await page.evaluate(() => WaffleNavHost.panes().map(p => [p.docId, p.active]));
    assert.equal(splitBefore.length, 2);
    assert.equal(splitBefore[1][1], true, "second pane is active before switch");

    // Undo in Sensor interface reverts ONLY Sensor interface's rename (switch to board pane first).
    await page.evaluate(() => WaffleNavHost.selectDocument(WaffleNavHost.project().documents.find(d => d.kind === "pcb").id));
    await page.evaluate(() => WaffleNavHost.historyGo(-1));
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().name), "Sensor board", "Sensor interface undo works after switching back");
    await page.evaluate(() => WaffleNavHost.historyGo(1));
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().name), "Sensor board rev B", "Sensor interface redo works");

    // Re-focus pane[1] before switching to Power supply, select an item in pane[1], and move its camera.
    // Follow is off here: it would ease panes[0] to the selected item after its camera is set.
    const splitBeforeSwitch = await page.evaluate(async () => {
      const follow = await WaffleLazy.need("WaffleSplitFollow");
      if (follow.follow()) WaffleNavHost.act("split-follow");
      if (follow.follow()) throw Error("Follow did not turn off");
      const panes = WaffleNavHost.panes();
      if (panes[1]) WaffleNavHost.activatePane(panes[1]);
      const sch = WaffleNavHost.doc();
      const schItem = sch.items.find(i => i.kind === "symbol" || i.kind === "part" || i.kind === "wire");
      if (schItem) WaffleNavHost.select([schItem.id], schItem.id);
      panes[0].view.restoreCamera({...panes[0].view.camera(), cx: 123, cy: 45, scale: 6});
      panes[1].view.restoreCamera({...panes[1].view.camera(), cx: 77, cy: 88, scale: 4});
      return {
        panes: WaffleNavHost.panes().map(p => [p.docId, p.active]),
        sel: WaffleNavHost.selection(),
        cam0: {cx: panes[0].view.camera().cx, cy: panes[0].view.camera().cy},
        cam1: {cx: panes[1].view.camera().cx, cy: panes[1].view.camera().cy}
      };
    });

    assert.ok(splitBeforeSwitch.sel.length > 0, "split pane[1] has a non-empty selection before switching");
    // Prime the palette search index before switching so we verify readyIndex()/searchAll() recover after a project switch.
    await page.evaluate(async () => {
      await WaffleLazy.need("WafflePalette");
      await WafflePalette.loadIndex();
    });

    // Switch back to Power supply and verify its edit, undo stack, and programmatic Quick Open index refresh.
    await page.evaluate(() => WaffleNavHost.act("next-project"));
    await page.waitForFunction(() => WaffleNavHost.project().name === "Power supply");
    const paletteApi = await page.evaluate(() => {
      const ready = WafflePalette.readyIndex();
      const hits = WafflePalette.searchAll("save", ">");
      return {ready, hitCount: hits?.length || 0};
    });
    assert.equal(paletteApi.ready, true, "WafflePalette.readyIndex() re-initializes after project switch");
    assert.ok(paletteApi.hitCount > 0, "WafflePalette.searchAll() returns commands after project switch");
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().name), "Power sheet 1", "Power supply kept its edit untouched");
    await page.evaluate(() => WaffleNavHost.historyGo(-1));
    assert.notEqual(await page.evaluate(() => WaffleNavHost.doc().name), "Power sheet 1", "Power supply has its own undo stack");
    await page.evaluate(() => WaffleNavHost.historyGo(1));
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().name), "Power sheet 1");

    // Switch back to Sensor interface and verify split pane order, active pane, pane[1] selection, and cameras did not swap.
    await page.evaluate(() => WaffleNavHost.act("prev-project"));
    await page.waitForFunction(() => WaffleNavHost.project().name === "Sensor interface");
    const splitAfterSwitch = await page.evaluate(() => {
      const panes = WaffleNavHost.panes();
      return {
        panes: WaffleNavHost.panes().map(p => [p.docId, p.active]),
        sel: WaffleNavHost.selection(),
        cam0: {cx: Math.round(panes[0].view.camera().cx), cy: Math.round(panes[0].view.camera().cy)},
        cam1: {cx: Math.round(panes[1].view.camera().cx), cy: Math.round(panes[1].view.camera().cy)}
      };
    });
    assert.deepEqual(splitAfterSwitch.panes, splitBeforeSwitch.panes,
      "split view preserves pane order and active pane across project switches");
    assert.deepEqual(splitAfterSwitch.sel, splitBeforeSwitch.sel,
      "split view preserves panes[1] selection across project switches");
    assert.deepEqual(splitAfterSwitch.cam0, splitBeforeSwitch.cam0,
      "split view preserves panes[0] camera across project switches");
    assert.deepEqual(splitAfterSwitch.cam1, splitBeforeSwitch.cam1,
      "split view preserves panes[1] camera across project switches");
    await page.evaluate(() => WaffleNavHost.act("split-close"));

    // 7. Inactive project + and ⋯ menus work directly on that inactive project.
    const secondDemoEntry = page.locator(".project-entry").nth(3);
    await secondDemoEntry.locator('[data-project-menu="more"]').click();
    const menu = page.locator(".nav-menu-portal > .nav-menu[role=menu]:not([inert])");
    await menu.waitFor();
    await menu.getByRole("menuitem", {name: "Switch to project", exact: true}).waitFor();
    await page.keyboard.press("Escape");
    await menu.waitFor({state: "hidden"});
    await secondDemoEntry.locator('[data-project-menu="add"]').click();
    await menu.waitFor();
    await menu.getByRole("menuitem", {name: "Add schematic sheet…", exact: true}).click();
    const addSheetDlg = page.getByRole("dialog", {name: "Add schematic sheet", exact: true});
    await addSheetDlg.getByRole("textbox").fill("Aux schematic");
    await addSheetDlg.getByRole("button", {name: "Add", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.doc().name === "Aux schematic");
    assert.equal(await page.evaluate(() => WaffleNavHost.projects().findIndex(p => p.active)), 3,
      "adding a document via an inactive project's + menu activates and modifies that project");

    // 8. Quick Open refreshes index on project switch and lists other open projects in this window.
    await page.evaluate(() => WaffleNavCommon.openPalette("files"));
    const palette = page.locator("dialog#palette[open]");
    await palette.waitFor();
    await palette.locator("input").fill("Power supply");
    await palette.getByRole("option", {name: /Power supply/}).first().click();
    await page.waitForFunction(() => WaffleNavHost.project().name === "Power supply");
    // Open Quick Open again on Power supply and verify Power supply's own document ("Power sheet 1") is indexed.
    await page.evaluate(() => WaffleNavCommon.openPalette("files"));
    await palette.waitFor();
    await palette.locator("input").fill("Power sheet 1");
    await palette.getByRole("option", {name: /Power sheet 1/}).first().waitFor();
    await page.keyboard.press("Escape");
    await palette.waitFor({state: "hidden"});

    // 9. File -> Open ("Open here") adds a foreign project alongside; parking it preserves its draft & hides it from available().
    await page.evaluate(text => { globalThis.__openKicad = WaffleNavHost.openFiles([new File([text], "AddedBoard.kicad_pcb")]); }, kicad);
    await page.getByRole("button", {name: "Open here", exact: true}).click();
    assert.equal(await page.evaluate(() => __openKicad), true);
    assert.equal(await page.evaluate(() => WaffleNavHost.project().name), "AddedBoard");
    assert.equal(await page.evaluate(() => WaffleNavHost.projects().length), 5);
    const addedImportId = await page.evaluate(() => WaffleNavHost.importSession()?.id);
    assert.ok(addedImportId, "AddedBoard has an active foreign import session");

    // Switch away to Power supply and verify AddedBoard's draft is NOT exposed in available(), while anyNeedsReview() stays true.
    await page.evaluate(() => WaffleNavHost.activateProject(WaffleNavHost.projects().find(p => p.name === "Power supply").id));
    await page.waitForFunction(() => WaffleNavHost.project().name === "Power supply");
    const parkedImportState = await page.evaluate(async id => ({
      inAvailable: (await WaffleForeignDrafts.available(WaffleNavHost)).some(r => r.writer === id),
      anyNeedsReview: WaffleForeignDrafts.anyNeedsReview(WaffleNavHost)
    }), addedImportId);
    assert.deepEqual(parkedImportState, {inAvailable: false, anyNeedsReview: true},
      "parked foreign import is not offered as crashed draft and still requires review");

    // 9b. Warm switch caching (Phase 4): verify strict LRU cap (=== 3 across 5 open projects),
    //     20/20 warm defs & WafflePalette search index reuse, and global library invalidation while parked.
    const warmCheck = await page.evaluate(async () => {
      const list = WaffleNavHost.projects();
      const origId = WaffleNavHost.activeProjectId();
      const [idA, idB] = [list[0].id, list[1].id];
      for (const p of list) {
        await WaffleNavHost.activateProject(p.id);
        WafflePalette.readyIndex();
      }
      const lruCap = WafflePalette.warmIndexCount();
      // 4-project cycle (1 active + 3 parked): popping nextProject before stashing previous keeps all 4 warm.
      const cycleIds = list.slice(0, 4).map(p => p.id);
      const cycleIx = new Map();
      for (const id of cycleIds) {
        await WaffleNavHost.activateProject(id);
        WafflePalette.readyIndex();
        cycleIx.set(id, WafflePalette.index());
      }
      let cycleHits = 0;
      for (const id of cycleIds) {
        await WaffleNavHost.activateProject(id);
        if (WafflePalette.index() === cycleIx.get(id)) cycleHits++;
      }
      await WaffleNavHost.activateProject(idB);
      WafflePalette.readyIndex();
      const defsB = WaffleNavHost.defs(), ixB = WafflePalette.index();
      await WaffleNavHost.activateProject(idA);
      WafflePalette.readyIndex();
      const defsA = WaffleNavHost.defs(), ixA = WafflePalette.index();
      const times = [];
      let defsHits = 0, indexHits = 0;
      for (let i = 0; i < 20; i++) {
        const target = i % 2 === 0 ? idB : idA;
        const t0 = performance.now();
        await WaffleNavHost.activateProject(target);
        times.push(performance.now() - t0);
        if (target === idB) {
          if (WaffleNavHost.defs() === defsB) defsHits++;
          if (WafflePalette.index() === ixB) indexHits++;
        } else {
          if (WaffleNavHost.defs() === defsA) defsHits++;
          if (WafflePalette.index() === ixA) indexHits++;
        }
      }
      times.sort((a, b) => a - b);
      const seqBeforeClean = WafflePalette.indexStats().syncSeq;
      WafflePalette.readyIndex();
      const seqAfterClean = WafflePalette.indexStats().syncSeq;
      await WaffleNavHost.activateProject(idB);
      globalThis.dispatchEvent(new CustomEvent("waffle-library-sources"));
      await WaffleNavHost.activateProject(idA);
      const seqBeforeLib = WafflePalette.indexStats().syncSeq;
      WafflePalette.readyIndex();
      const seqAfterLib = WafflePalette.indexStats().syncSeq;
      const sameIxAfterLib = WafflePalette.index() === ixA;
      await WaffleNavHost.activateProject(origId);
      return {
        lruCap, cycleHits, defsHits, indexHits,
        cleanSynced: seqAfterClean !== seqBeforeClean,
        libSynced: seqAfterLib !== seqBeforeLib,
        sameIxAfterLib,
        p50: times[Math.floor(times.length * 0.5)],
        p95: times[Math.floor(times.length * 0.95)]
      };
    });
    assert.equal(warmCheck.lruCap, 3, "warm search index LRU stays bounded to 3 across 5 open projects");
    assert.equal(warmCheck.cycleHits, 4, "4 open projects (1 active + 3 parked) cycle warm without self-eviction");
    assert.equal(warmCheck.defsHits, 20, "defs Map reused warm on all 20 switches");
    assert.equal(warmCheck.indexHits, 20, "WafflePalette search index reused warm on all 20 switches");
    assert.equal(warmCheck.cleanSynced, false, "clean warm switch does not trigger redundant search re-index");
    assert.equal(warmCheck.libSynced, true, "global library event while parked triggers re-index on return");
    assert.equal(warmCheck.sameIxAfterLib, true, "global library invalidation re-syncs existing IX container");

    // Switch back to AddedBoard and close it with Discard -> returns to adjacent open project, NOT Start page.
    await page.evaluate(() => WaffleNavHost.activateProject(WaffleNavHost.projects().find(p => p.name === "AddedBoard").id));
    await page.waitForFunction(() => WaffleNavHost.project().name === "AddedBoard" && WaffleNavHost.importSession()?.id);
    await page.evaluate(() => { WaffleNavHost.act("close-project"); });
    await page.locator("dialog.foreign-import-close [data-choice=discard]").click();
    await page.waitForFunction(() => WaffleNavHost.projects().length === 4);
    assert.equal(await page.evaluate(() => WaffleStartPage.isOpen()), false, "closing one of several projects does not open Start page");

    // 10. Closing a dirty inactive project: Cancel keeps active project untouched; Don't Save closes in background.
    const dirtyInactive = await page.evaluate(() => WaffleNavHost.projects().find(p => !p.active && p.dirty && p.name === "Power supply")?.id
      || WaffleNavHost.projects().find(p => !p.active && p.dirty)?.id);
    assert.ok(dirtyInactive, "found a dirty inactive project");
    const activeBeforeDirtyClose = await page.evaluate(() => WaffleNavHost.activeProjectId());
    await page.locator(`.project-entry[data-project-id="${dirtyInactive}"] .project-tree > summary`).click({button: "right"});
    await menu.waitFor();
    await menu.getByRole("menuitem", {name: "Close project", exact: true}).click();
    const closeAsk = page.locator("dialog.close-project-dialog[open]");
    await closeAsk.waitFor();
    await closeAsk.getByRole("button", {name: "Cancel", exact: true}).click();
    await closeAsk.waitFor({state: "hidden"});
    assert.equal(await page.evaluate(() => WaffleNavHost.activeProjectId()), activeBeforeDirtyClose,
      "cancelling close of dirty inactive project keeps active project");
    assert.equal(await page.evaluate(() => WaffleNavHost.projects().length), 4);

    await page.locator(`.project-entry[data-project-id="${dirtyInactive}"] .project-tree > summary`).click({button: "right"});
    await menu.waitFor();
    await menu.getByRole("menuitem", {name: "Close project", exact: true}).click();
    await closeAsk.waitFor();
    await closeAsk.getByRole("button", {name: "Don’t save", exact: true}).click();
    await page.waitForFunction(id => !WaffleNavHost.projects().some(p => p.id === id), dirtyInactive);
    assert.equal(await page.evaluate(() => WaffleNavHost.activeProjectId()), activeBeforeDirtyClose,
      "Don't Save on dirty inactive project closes it without switching active project");
    assert.equal(await page.evaluate(() => WaffleNavHost.projects().length), 3);

    // Closing a clean inactive project via context menu closes immediately without a prompt;
    // if the active project is collapsed and focus was inside the removed project, focus moves to the visible active summary.
    await page.evaluate(() => WaffleNavHost.act("start-page"));
    await home.waitFor();
    await home.locator("[data-start-action=demo]").click();
    await home.waitFor({state: "hidden"});
    const cleanInactive = await page.evaluate(() => WaffleNavHost.activeProjectId());
    assert.equal(await page.evaluate(() => WaffleNavHost.isDirty()), false, "fresh Demo is clean");
    await page.evaluate(id => WaffleNavHost.activateProject(id), activeBeforeDirtyClose);
    await page.waitForFunction(id => WaffleNavHost.activeProjectId() === id, activeBeforeDirtyClose);
    await page.evaluate(() => {
      const activeTree = document.querySelector('.project-entry[data-active="true"] .project-tree');
      if (activeTree) activeTree.open = false;
    });
    await page.locator(`.project-entry[data-project-id="${cleanInactive}"] .project-tree > summary`).focus();
    await page.locator(`.project-entry[data-project-id="${cleanInactive}"] .project-tree > summary`).click({button: "right"});
    await menu.waitFor();
    await menu.getByRole("menuitem", {name: "Close project", exact: true}).click();
    await page.waitForFunction(id => !WaffleNavHost.projects().some(p => p.id === id), cleanInactive);
    assert.equal(await page.locator("dialog[open]").count(), 0, "clean inactive project closes without a save dialog");
    assert.equal(await page.evaluate(() => document.activeElement?.matches('.project-entry[data-active="true"] .project-tree > summary')), true,
      "when active project is collapsed, removing focused inactive project moves focus to visible active summary");
    await page.evaluate(() => {
      const activeTree = document.querySelector('.project-entry[data-active="true"] .project-tree');
      if (activeTree) activeTree.open = true;
    });

    // 11. Closing Project 1 (which owned the initial static .project-entry DOM) releases it for GC!
    const firstId = await page.evaluate(() => {
      const p1 = WaffleNavHost.projects()[0];
      globalThis.__p1Ref = new WeakRef(p1.project);
      return p1.id;
    });
    // Ensure Project 1 is inactive before closing, or close it directly if active.
    if (await page.evaluate(id => WaffleNavHost.activeProjectId() === id, firstId)) {
      await page.evaluate(() => WaffleNavHost.act("next-project"));
      await page.waitForFunction(id => WaffleNavHost.activeProjectId() !== id, firstId);
    }
    const p1Dirty = await page.evaluate(id => WaffleNavHost.projectEntryInfo(id).dirty, firstId);
    await page.locator(`.project-entry[data-project-id="${firstId}"] .project-tree > summary`).click({button: "right"});
    await menu.waitFor();
    await menu.getByRole("menuitem", {name: "Close project", exact: true}).click();
    if (p1Dirty) {
      await closeAsk.waitFor();
      await closeAsk.getByRole("button", {name: "Don’t save", exact: true}).click();
    }
    await page.waitForFunction(id => !WaffleNavHost.projects().some(p => p.id === id), firstId);
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("HeapProfiler.enable");
    let collected = false;
    for (let i = 0; i < 8 && !collected; i++) {
      await cdp.send("HeapProfiler.collectGarbage");
      collected = await page.evaluate(() => globalThis.__p1Ref.deref() === undefined);
      if (!collected) await page.waitForTimeout(500);
    }
    await cdp.detach();
    assert.equal(collected, true, "closing Project 1 in a multi-project window releases its project object for GC");

    // 12. Closing remaining projects one by one; closing the LAST project returns to empty starter + Start page.
    const remaining = await page.evaluate(() => WaffleNavHost.projects().length);
    for (let left = remaining; left >= 1; left--) {
      const dirty = await page.evaluate(() => WaffleNavHost.isDirty());
      await page.evaluate(() => { WaffleNavHost.act("close-project"); });
      if (dirty) {
        const ask = page.locator("dialog.close-project-dialog[open]");
        await ask.waitFor();
        await ask.getByRole("button", {name: "Don’t save", exact: true}).click();
      }
      if (left > 1) {
        await page.waitForFunction(n => WaffleNavHost.projects().length === n, left - 1);
        assert.equal(await page.evaluate(() => WaffleNavHost.isStarter()), false);
      } else {
        await page.waitForFunction(() => WaffleNavHost.isStarter() && WaffleStartPage.isOpen());
      }
    }

    assert.deepEqual(errors, []);
    console.log("PASS multi-project window: New Project, templates, Demo, Open here, keyboard nav, split preservation, foreign import parking, Quick Open, dirty/clean inactive close, GC release, and closing last");
  } finally { await page.close(); }
};

if (require.main === module) (async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ?
    {executablePath: process.env.CHROME} : {channel: "chrome"});
  try { await module.exports(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
