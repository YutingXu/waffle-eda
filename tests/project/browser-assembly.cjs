"use strict";
// End-to-end browser test for the Assembly tab using REAL WaffleAssemblySource.open(host),
// REAL background Web Worker (worker-source.js), REAL Format-2 folderOpenChild stand-in host,
// REAL WaffleAssemblyLive, REAL WaffleAssembly3D WebGL viewer, REAL assembly.step Export, and REAL Release:
//   1. Publish Interface from an open PCB without opening the Assembly tab (1 undo step).
//   2. Draft 649 product (Host + 4 Cards + harnesses): real folderOpenChild loading (peak <= 1 grant, 0 leaked),
//      Overview first, no Variants tab on simple product, Connections windowed table, connector face + trace,
//      Quantities (5x), Review Update dialog, 3D empty state -> Place first board at origin -> 3D view + Fit/Position sections,
//      Tab Export menu -> Product 3D (.step) background job, real Release execution (freeze + finish + apply + STEP in zip), 1-step Undo.
//   3. Nested product with variants & ribbon cables (Instrument + Sensor module + Europe/US/Demo):
//      multi-round folderOpenChild loading, nested module expand/read-only, synced variant switcher, Variants matrix,
//      Quantities per variant, Ribbon cable strip, Nested 3D view (shared meshes + routed cables), Nested Export STEP, Release dialog.
//   4. 200 boards / 500 connections smoothness & sidebar capping check + light, dark, and touch layout check.
// Optional screenshot capture: set WAFFLE_ASSEMBLY_SHOTS=<dir> to save PNGs in light, dark, and touch.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const {chromium} = require("../support/playwright.cjs");
const D = require("../support/assembly-demo.cjs");
const N = require("../support/nested-demo.cjs");
N.modules(true);
const {serializeFolders, folderHost} = require("../support/assembly-folders.cjs");

const editorUrl = pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href;
const shotsDir = process.env.WAFFLE_ASSEMBLY_SHOTS ? path.resolve(process.env.WAFFLE_ASSEMBLY_SHOTS) : null;
if (shotsDir) fs.mkdirSync(shotsDir, {recursive: true});

async function shot(page, name) {
  if (!shotsDir) return;
  await page.waitForTimeout(150);
  await page.screenshot({path: path.join(shotsDir, name + ".png")});
}

async function setTheme(page, preset) {
  await page.evaluate(p => WaffleTheme.set({preset: p, followSystem: false}, {persist: false}), preset);
  await page.waitForTimeout(100);
}

function buildStressProduct() {
  const A = globalThis.Waffle, uuid = globalThis.WaffleUUID.next;
  const spring = D.component("P", ["1", "2"]);
  let boardProj = D.project("Node", [D.placed(spring, "J1", 10, 10, {"1": "SIG", "2": "GND"})], [spring], 40);
  const items = D.boardOf(boardProj).items;
  D.publish(boardProj, "J1", [D.contact("P1", "signal", items[0].id, "1"), D.contact("P2", "return", items[0].id, "2")]);
  boardProj = D.reopen(boardProj);
  const rev = D.release(boardProj, "A"), face = D.faceOf(boardProj, "J1"), pcbId = D.boardOf(boardProj).id;
  const prod = A.project("LargeRack"), srcId = uuid();
  prod["assembly." + srcId] = {format: "waffle-assembly-1", type: "source", name: "Node", project: {id: boardProj.id, path: "Node/Node.waffle"}, pcb: pcbId, revision: rev};
  const instIds = [];
  for (let i = 0; i < 200; i++) {
    const id = uuid();
    prod["assembly." + id] = {format: "waffle-assembly-1", type: "instance", name: "Card " + (i + 1), source: srcId, variant: null};
    instIds.push(id);
  }
  for (let m = 0; m < 500; m++) {
    const a = instIds[m % 200], b = instIds[(m + 1 + Math.floor(m / 200)) % 200];
    if (a === b) continue;
    const id = uuid();
    prod["assembly." + id] = {
      format: "waffle-assembly-1", type: "mate", name: "Link " + (m + 1),
      from: [a, face.id], to: [b, face.id],
      pins: [{from: face.contacts[0].id, to: face.contacts[0].id}, {from: face.contacts[1].id, to: face.contacts[1].id}]
    };
  }
  return {product: prod, owners: [boardProj]};
}

require("../support/async-suite.cjs")(async () => {
  const demo = D.build({harness: true});
  // Add a second released revision B on Card with P3 role changed for Review Update testing.
  const R = globalThis.WaffleRevisions, S = globalThis.WaffleAssembly;
  R.newFrom(demo.card, demo.revisions.card.id, {letter: "B"});
  const cardFace = D.faceOf(demo.card, "Edge");
  S.edit(demo.card, {op: "publish", id: cardFace.id, name: "Edge", pcb: D.boardOf(demo.card).id,
    contacts: cardFace.contacts.map(c => c.name === "P3" ? {...c, role: "temperature"} : c)});
  D.release(demo.card, "B");

  const nested = N.build({tidy: false});
  const obsDemo = D.build({harness: true});
  R.setStatus(obsDemo.card, obsDemo.revisions.card.id, "obsolete");
  for (const cid of obsDemo.instances.cards) S.edit(obsDemo.product, {op: "set", id: cid, values: {installed: false}});
  const stress = buildStressProduct();
  const demoFolders = serializeFolders(demo.owners);
  const obsFolders = serializeFolders(obsDemo.owners);
  const nestedFolders = serializeFolders(nested.owners);
  const stressFolders = serializeFolders(stress.owners);

  const browser = await chromium.launch({headless: true, args: ["--allow-file-access-from-files"], ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  const context = await browser.newContext({viewport: {width: 1380, height: 860}});
  const page = await context.newPage();
  page.setDefaultTimeout(25000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  // The code of the menus arrives when the first one has been asked for, and its panel drawn again meanwhile.
  let menusArrive;
  const menusHeld = new Promise(resolve => { menusArrive = resolve; });
  await page.route(/\/context-menu\.js/, async route => { await menusHeld; await route.continue(); });

  try {
    await page.goto(editorUrl);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => globalThis.WaffleNavHost?.doc?.()?.kind === "pcb");

    // ------------------------------------------------------------------ 1. Publish Interface without opening Assembly tab (+ Blocker 3 regression: preserves original allContacts indices)
    const pubResult = await page.evaluate(async () => {
      const h = WaffleNavHost;
      await WaffleLazy.need(["WaffleAssembly", "WaffleAssemblyDialogs"]);
      const doc = h.doc();
      const allContacts = WaffleAssembly.contacts(h.project(), doc.id, null);
      // Pick a component whose pads are NOT at index 0 of allContacts to verify Blocker 3 fix!
      const refs = [...new Set(allContacts.map(c => c.ref).filter(Boolean))];
      const targetRef = refs.length > 1 ? refs[1] : refs[0];
      const targetOwnerId = allContacts.find(c => c.ref === targetRef)?.ownerId;
      const origSelected = h.selectedItems;
      if (targetOwnerId) h.selectedItems = () => [{id: targetOwnerId}];
      const beforeKeys = Object.keys(h.project()).filter(k => k.startsWith("interface.")).length;
      const p = WaffleAssemblyDialogs.publish(h);
      await new Promise(r => setTimeout(r, 80));
      const dlg = document.querySelector("dialog[open]");
      const nameVal = dlg?.querySelector("input[aria-label='Interface name']")?.value || "";
      const hasSearch = !!dlg?.querySelector("input[type=search]");
      const okBtn = dlg?.querySelector("[data-variant=primary], footer button:last-child");
      const hasDlg = !!dlg;
      okBtn?.click();
      await p;
      h.selectedItems = origSelected;
      const afterKeyNames = Object.keys(h.project()).filter(k => k.startsWith("interface."));
      const addedRow = h.project()[afterKeyNames[afterKeyNames.length - 1]];
      const pickedOwners = [...new Set((addedRow?.contacts || []).map(c => c.ownerId))];
      h.act("undo");
      const undoneKeys = Object.keys(h.project()).filter(k => k.startsWith("interface.")).length;
      return {hasDlg, beforeKeys, afterKeys: afterKeyNames.length, undoneKeys, tabOpen: globalThis.WaffleDocViews?.isOpen?.("assembly") || false, targetRef, targetOwnerId, nameVal, hasSearch, pickedOwners};
    });
    assert.equal(pubResult.hasDlg, true, "Publish interface dialog opened");
    assert.equal(pubResult.afterKeys, pubResult.beforeKeys + 1, "Publish interface added one interface row");
    assert.equal(pubResult.undoneKeys, pubResult.beforeKeys, "Undo reverted Publish interface in 1 step");
    assert.equal(pubResult.tabOpen, false, "Assembly tab did not open for Publish interface");
    assert.equal(pubResult.hasSearch, true, "Publish interface has pad search field");
    if (pubResult.targetOwnerId) {
      assert.equal(pubResult.nameVal, pubResult.targetRef, "Publish interface defaults name to selected component designator");
      assert.deepEqual(pubResult.pickedOwners, [pubResult.targetOwnerId], "Publish interface pre-selected ONLY the selected component's pads (not index 0..k-1)");
    }
    console.log("PASS 1. Publish Interface preserves selected component pad indices, defaults name, has search/filter, and undoes in 1 step");

    // Install stand-in desktop WaffleHost exercising real WaffleAssemblySource + folderOpenChild + Format-2 worker decoding
    await page.evaluate(() => {
      window.__exportedFiles = [];
      const origExport = WaffleNavHost.exportFile;
      WaffleNavHost.exportFile = async (name, data) => {
        const bytes = typeof data === "string" ? new TextEncoder().encode(data) : new Uint8Array(data);
        window.__exportedFiles.push({name, bytes: bytes.length, text: typeof data === "string" ? data : null, raw: bytes});
        return true;
      };
      window.__origExport = origExport;
    });
    await page.evaluate("window.__installFolderHost = " + folderHost);

    // ------------------------------------------------------------------ 2. Draft 649 product via real WaffleAssemblySource + folderOpenChild
    await page.evaluate(async ({product, folders}) => {
      await WaffleLazy.need(["WaffleAssemblyUI", "WaffleFormat2"]);
      window.__installFolderHost(folders);
      await WaffleNavHost.replaceProject(product, {force: true, dirty: false});
      await WaffleAssemblyUI.open(WaffleNavHost);
    }, {product: demo.product, folders: demoFolders});

    await page.waitForSelector(".asm .asm-stage canvas");
    await page.waitForFunction(() => WaffleAssemblyUI.current()?.state?.report != null);

    const draft649 = await page.evaluate(() => {
      const tab = WaffleAssemblyUI.current();
      const tabs = [...document.querySelectorAll(".asm .ui-tab")].map(b => b.textContent.trim());
      return {view: tab.state.view, tabs, boards: tab.state.boards.length, rows: tab.state.report.rows.length, stats: {...window.__folderStats}};
    });
    assert.equal(draft649.view, "overview", "Overview is the first view");
    assert.deepEqual(draft649.tabs, ["Overview", "Connections", "Quantities", "3D"], "Variants tab hidden on simple product");
    assert.equal(draft649.boards, 5);
    assert.equal(draft649.rows, 12);
    assert.ok(draft649.stats.childOpens >= 2, "Real folderOpenChild read Host and Card folders");
    assert.ok(draft649.stats.peakOpenGrants <= 1, "macOS 8-grant discipline: peak <= 1 child grant open");
    assert.equal(draft649.stats.openGrants, 0, "0 child grants left open after load");
    await setTheme(page, "light");
    await shot(page, "01-draft649-overview-light");
    await setTheme(page, "dark");
    await shot(page, "02-draft649-overview-dark");

    // Select Bay 1 -> check connector face SVG and trace
    await page.locator(".asm .asm-side .ui-row", {hasText: "Bay 1"}).click();
    await page.waitForSelector(".asm .asm-detail .asm-svg");
    const faceCheck = await page.evaluate(() => ({
      svgs: document.querySelectorAll(".asm .asm-detail .asm-svg").length,
      hasVia: (document.querySelector(".asm .asm-detail .asm-svg")?.textContent || "").includes("1k"),
      contactRows: document.querySelectorAll(".asm .asm-detail .asm-contacts tbody tr").length
    }));
    assert.equal(faceCheck.svgs, 1, "Connector face SVG rendered");
    assert.equal(faceCheck.hasVia, true, "Harness 1k resistor shown on connector face");
    assert.equal(faceCheck.contactRows, 3);
    await setTheme(page, "light");
    await shot(page, "03-draft649-face-light");

    // Switch to Connections windowed table
    await page.locator(".asm .ui-tab", {hasText: "Connections"}).click();
    await page.waitForSelector(".asm .asm-scroll .asm-table tbody tr");
    const connRows = await page.locator(".asm .asm-scroll .asm-table tbody tr").count();
    assert.ok(connRows >= 16, "Windowed connections table shows 4 headers + 12 pin rows");

    // Regression: pressing Enter on a Connections table row keeps keyboard focus inside tbody so ArrowDown continues navigating
    const connFirstRow = page.locator(".asm .asm-scroll .asm-table tbody tr[data-conn-row][tabindex='0']").first();
    await connFirstRow.focus();
    await page.keyboard.press("ArrowDown");
    const connBeforeEnter = await page.evaluate(() => {
      const tb = document.querySelector(".asm .asm-scroll .asm-table tbody");
      const tr = document.activeElement?.closest?.("tr[data-conn-row]");
      return {inTbody: !!tb?.contains(document.activeElement), r: tr?.dataset?.r ?? null};
    });
    assert.equal(connBeforeEnter.inTbody, true, "ArrowDown kept focus inside Connections tbody");
    await page.keyboard.press("Enter");
    const connAfterEnter = await page.evaluate(() => {
      const tb = document.querySelector(".asm .asm-scroll .asm-table tbody");
      const tr = document.activeElement?.closest?.("tr[data-conn-row]");
      return {
        inTbody: !!tb?.contains(document.activeElement),
        selected: tr?.getAttribute("aria-selected") === "true",
        r: tr?.dataset?.r ?? null,
        chosenKind: WaffleAssemblyUI.current()?.state?.chosen?.kind ?? null
      };
    });
    assert.equal(connAfterEnter.inTbody, true, "Enter on Connections row kept focus inside tbody (did not drop to BODY)");
    assert.equal(connAfterEnter.selected, true, "Focused row after Enter is the newly selected row");
    assert.equal(connAfterEnter.chosenKind, "mate", "Enter updated tab.state.chosen");
    await page.keyboard.press("ArrowDown");
    const connAfterNextArrow = await page.evaluate(() => {
      const tb = document.querySelector(".asm .asm-scroll .asm-table tbody");
      const tr = document.activeElement?.closest?.("tr[data-conn-row]");
      return {inTbody: !!tb?.contains(document.activeElement), r: tr?.dataset?.r ?? null};
    });
    assert.equal(connAfterNextArrow.inTbody, true, "ArrowDown after Enter still navigates inside tbody");
    assert.notEqual(connAfterNextArrow.r, connAfterEnter.r, "ArrowDown after Enter advanced to the next row");
    // An answer of the worker draws the table again, as it can between two keys. The focus stays on its row, not on the chosen one.
    assert.equal(await page.evaluate(async () => { await WaffleAssemblyUI.current().refresh(); return document.activeElement?.closest?.("tr[data-conn-row]")?.dataset.r; }), connAfterNextArrow.r);

    // Switch to Quantities for 5 products
    await page.locator(".asm .ui-tab", {hasText: "Quantities"}).click();
    await page.evaluate(() => WaffleAssemblyUI.current().set({build: 5}));
    await page.waitForFunction(() => WaffleAssemblyUI.current()?.state?.quantities?.parts?.length >= 2);
    const qty649 = await page.evaluate(() => {
      const q = WaffleAssemblyUI.current().state.quantities;
      return {boards: q.boards.map(b => [b.name, b.quantity]), parts: q.parts.map(p => [p.comment, p.quantity])};
    });
    assert.ok(qty649.boards.some(([n, q]) => n === "Host" && q === 5), "5 hosts");
    assert.ok(qty649.boards.some(([n, q]) => n === "Card" && q === 20), "20 cards");
    assert.ok(qty649.parts.some(([c, q]) => c === "Spring" && q === 60), "60 springs");
    assert.ok(qty649.parts.some(([c, q]) => c === "1k" && q === 20), "20 resistors");

    // Switch to 3D view: empty state -> click "Place first board at origin" -> place 2 cards -> inspect 3D + Fit/Position sections + Export STEP!
    await page.locator(".asm .ui-tab", {hasText: "3D"}).click();
    await page.waitForSelector(".asm-3d");
    await page.waitForFunction(() => document.querySelector(".asm-3d")?.textContent?.includes("Place first board at origin"));
    await page.locator(".asm-3d button", {hasText: "Place first board at origin"}).click();
    await page.waitForFunction(() => [...WaffleAssemblyUI.current().state.model.instances.values()].some(i => i.pose));
    // Place two cards above Host so 3D view shows multiple shared-mesh boards
    await page.evaluate(async () => {
      const tab = WaffleAssemblyUI.current();
      const cards = [...tab.state.model.instances.values()].filter(i => i.name !== "Host").slice(0, 2);
      await tab.edit(cards.map((c, idx) => ({op: "place", instance: c.id, pose: {datum: null, on: null, at: [10 + idx * 24, 5, 6], turn: [0, 0, 0]}})));
      const hostInst = [...tab.state.model.instances.values()].find(i => i.name === "Host");
      tab.choose({kind: "instance", id: hostInst.id});
    });
    await page.waitForFunction(() => {
      const det = document.querySelector(".asm-page[data-view='3d'] .asm-detail")?.textContent || "";
      const aside = document.querySelector(".asm-3d aside");
      const canvas = document.querySelector(".asm-3d canvas");
      return det.includes("Fit") && det.includes("Position")
        && document.querySelectorAll(".asm-page[data-view='3d'] > .ui-toolbar").length === 1
        && aside && aside.style.display !== "none" && (aside.textContent || "").includes("No position")
        && aside.querySelectorAll(".ui-row").length === [...WaffleAssemblyUI.current().state.model.instances.values()].filter(i => !i.pose).length
        && canvas && canvas.width > 0;
    });
    const d3Check649 = await page.evaluate(() => {
      const det = document.querySelector(".asm-page[data-view='3d'] .asm-detail");
      const detRect = det?.getBoundingClientRect();
      const offsetInp = det?.querySelector("input[data-key='at-X']");
      const offsetRect = offsetInp?.getBoundingClientRect();
      const offsetZ = det?.querySelector("input[data-key='at-Z']");
      const turnZ = det?.querySelector("input[data-key='turn-Z']");
      const innerW = el => {
        if (!el) return 0;
        const cs = getComputedStyle(el);
        return el.getBoundingClientRect().width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - parseFloat(cs.borderLeftWidth) - parseFloat(cs.borderRightWidth);
      };
      const fitSec = [...(det?.querySelectorAll("section.ui-section") || [])].find(s => (s.querySelector(".ui-section-title")?.textContent || "").trim() === "Fit");
      const fitRect = fitSec?.getBoundingClientRect();
      return {
        toolbars: document.querySelectorAll(".asm-page[data-view='3d'] .ui-toolbar").length,
        hoisted: document.querySelectorAll(".asm-page[data-view='3d'] > .ui-toolbar").length,
        hasApart: !!document.querySelector(".asm-page[data-view='3d'] input[aria-label='Apart']"),
        canvas: !!document.querySelector(".asm-3d canvas"),
        noPosList: (document.querySelector(".asm-3d aside")?.textContent || "").includes("No position"),
        hasFitSection: (det?.textContent || "").includes("Fit"),
        hasPosSection: (det?.textContent || "").includes("Position"),
        offsetVisible: !!(detRect && offsetRect && offsetRect.top >= detRect.top - 1 && offsetRect.bottom <= detRect.bottom + 2),
        fitVisible: !!(detRect && fitRect && fitRect.top >= detRect.top - 1 && fitRect.bottom <= detRect.bottom + 2),
        offsetZInnerW: innerW(offsetZ),
        turnZInnerW: innerW(turnZ)
      };
    });
    assert.equal(d3Check649.toolbars, 1, "Single unified 3D toolbar (no duplicate Clearance toolbar)");
    assert.equal(d3Check649.hoisted, 1, "3D toolbar is hoisted into .asm-page[data-view='3d'] top row");
    assert.equal(d3Check649.hasApart, true, "3D toolbar includes Apart exploded-view slider");
    assert.equal(d3Check649.canvas, true, "3D canvas rendered");
    assert.equal(d3Check649.noPosList, true, "Unplaced cards listed under No position");
    assert.equal(d3Check649.hasFitSection, true, "WaffleAssembly3D.sections Fit section mounted");
    assert.equal(d3Check649.hasPosSection, true, "WaffleAssembly3D.sections Position section mounted");
    assert.equal(d3Check649.offsetVisible, true, "P2-2: 3D detail pane shows Position Offset above the fold without scrolling");
    assert.equal(d3Check649.fitVisible, true, "P2-2: 3D detail pane shows Fit section above the fold without scrolling");
    assert.ok(d3Check649.offsetZInnerW >= 32, `P2-1: 3D Position Offset Z content width (${d3Check649.offsetZInnerW.toFixed(1)} px) stays legible (>= 32 px)`);
    assert.ok(d3Check649.turnZInnerW >= 32, `P2-1: 3D Position Turn Z content width (${d3Check649.turnZInnerW.toFixed(1)} px) stays legible (>= 32 px)`);
    // Also verify Seat from connection <select> stays legible when direct mates exist (harness: false).
    const seatSelCheck = await page.evaluate(async () => {
      const tab = WaffleAssemblyUI.current();
      const m = [...tab.state.model.mates.values()][0];
      const directPins = m.pins.map(({from, to}) => ({from, to}));
      await tab.edit([{op: "connect", id: m.id, name: m.name, from: m.from, to: m.to, pins: directPins}]);
      await new Promise(r => setTimeout(r, 80));
      const sel = document.querySelector(".asm-page[data-view='3d'] .asm-detail .asm-seat-row select");
      const cs = sel ? getComputedStyle(sel) : null;
      const innerW = sel && cs ? sel.getBoundingClientRect().width - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight) - parseFloat(cs.borderLeftWidth) - parseFloat(cs.borderRightWidth) : 0;
      const outerW = sel ? sel.getBoundingClientRect().width : 0;
      WaffleNavHost.act("undo");
      await new Promise(r => setTimeout(r, 80));
      return {found: !!sel, outerW, innerW};
    });
    assert.equal(seatSelCheck.found, true, "P2-1: Seat from connection select rendered for direct mate");
    assert.ok(seatSelCheck.innerW >= 44, `P2-1: Seat select content width (${seatSelCheck.innerW.toFixed(1)} px, outer ${seatSelCheck.outerW.toFixed(1)} px) stays legible (>= 44 px)`);
    // An open menu stays while results arrive, and what it stands in is drawn once it closes, with the focus where it was.
    const menu = page.locator(".nav-menu"), noPosition = page.locator(".asm-3d-unplaced .ui-row"), unplaced = await noPosition.count();
    const exportOf = bar => page.locator(bar).getByRole("button", {name: "Export", exact: true});
    for (const [view, button] of [["3D", noPosition.first().getByRole("button", {name: "Actions"})], ["3D", page.locator(".asm-bar [data-key=bar-add]")], ["3D", exportOf(".asm-bar")], ["Quantities", exportOf(".asm-page > .ui-toolbar")]]) {
      await page.locator(".asm .ui-tab", {hasText: view}).click();
      const results = () => page.evaluate(async () => { const tab = WaffleAssemblyUI.current(); await tab.refresh({compare: true}); await tab.need("fit", {force: true}); await new Promise(r => setTimeout(r, 100)); });
      await button.click(); await results();
      menusArrive(); await menu.waitFor();
      await results();
      assert.equal(await menu.count(), 1, "the menu stays open: " + view);
      await page.keyboard.press("Escape"); await menu.waitFor({state: "detached"});
      await button.and(page.locator(":focus")).waitFor().catch(() => assert.fail("the focus is on the menu's button: " + view));
    }
    await page.locator(".asm .ui-tab", {hasText: "3D"}).click();
    await noPosition.last().getByRole("button", {name: "Actions"}).click(); await menu.waitFor();
    await page.evaluate(async () => { const tab = WaffleAssemblyUI.current(); await tab.edit([{op: "place", instance: document.querySelector(".asm-3d-unplaced .ui-row").dataset.key.slice("unplaced:".length), pose: {datum: null, on: null, at: [60, 5, 6], turn: [0, 0, 0]}}]); await tab.need("fit"); });
    assert.deepEqual([await menu.count(), await noPosition.count()], [1, unplaced]);
    await page.keyboard.press("Escape");
    await page.waitForFunction(n => document.querySelectorAll(".asm-3d-unplaced .ui-row").length === n, unplaced - 1);
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await page.waitForFunction(n => document.querySelectorAll(".asm-3d-unplaced .ui-row").length === n, unplaced);
    await setTheme(page, "light");
    await shot(page, "04-draft649-3d-light");
    await setTheme(page, "dark");
    await shot(page, "05-draft649-3d-dark");

    // Test Tab Export menu -> Product 3D (.step)... background job
    await page.evaluate(() => { window.__exportedFiles.length = 0; });
    await page.locator(".asm .asm-bar button", {hasText: "Export"}).click();
    await page.locator(".menu-items button, [role=menuitem]", {hasText: "Product 3D (.step)"}).click();
    await page.waitForFunction(() => window.__exportedFiles.some(f => f.name.endsWith(".step")));
    const stepExport649 = await page.evaluate(() => {
      const f = window.__exportedFiles.find(x => x.name.endsWith(".step"));
      return {name: f?.name, okHeader: f?.text?.startsWith("ISO-10303-21;"), hasNauo: f?.text?.includes("NEXT_ASSEMBLY_USAGE_OCCURRENCE")};
    });
    assert.equal(stepExport649.okHeader, true, "Exported valid ISO-10303-21 STEP file");
    assert.equal(stepExport649.hasNauo, true, "STEP file uses AP214 assembly instancing");

    // Test Review Update dialog on Card (Rev A -> Rev B with P3 role change, P1.6)
    await page.locator(".asm .ui-tab", {hasText: "Overview"}).click();
    const reviewCheck = await page.evaluate(async () => {
      const tab = WaffleAssemblyUI.current();
      const cardSrc = [...tab.state.model.sources.values()].find(s => s.name === "Card");
      const p = tab.command("assembly-review-update", cardSrc.id); // the row it is asked at, whatever is chosen
      for (let i = 0; i < 60; i++) {
        const dlg = document.querySelector("dialog[open]");
        if (dlg && !(dlg.textContent || "").includes("Comparing revisions")) break;
        await new Promise(r => setTimeout(r, 40));
      }
      const dlg = document.querySelector("dialog[open]");
      const text = dlg?.textContent || "";
      const svgPads = dlg ? dlg.querySelectorAll(".asm-review figure svg .asm-svg-pad").length : 0;
      const keepBtn = [...(dlg?.querySelectorAll("button") || [])].find(b => /Keep|Cancel/i.test(b.textContent || ""));
      keepBtn?.click();
      await p;
      return {
        opened: !!dlg,
        hasRoleProblem: /temperature|role|P3/i.test(text),
        hasNotRead: /has not been read|joined → unknown/i.test(text),
        svgPads
      };
    });
    assert.equal(reviewCheck.opened, true, "Review Update dialog opened");
    assert.equal(reviewCheck.hasRoleProblem, true, "Review Update shows real P3 role mismatch");
    assert.equal(reviewCheck.hasNotRead, false, "Review Update loaded target revision (no 'has not been read' or 'joined -> unknown')");
    assert.ok(reviewCheck.svgPads > 0, "Review Update draws real contact pads on board silhouettes (svgPads=" + reviewCheck.svgPads + ")");

    // Accept for selected boards…, with no board selected, asks for one and writes nothing.
    {
      const dlg = page.locator("dialog[open]").last(), stored = () => page.evaluate(() => JSON.stringify(WaffleNavHost.project())), was = await stored();
      await page.evaluate(() => { const tab = WaffleAssemblyUI.current(); void tab.command("assembly-review-update", [...tab.state.model.sources.values()].find(s => s.name === "Card").id); });
      await dlg.locator("button", {hasText: "Accept for selected boards…"}).click();
      const boxes = dlg.locator("input[type=checkbox]");
      for (let i = await boxes.count(); i--;) await boxes.nth(i).uncheck();
      await dlg.locator("[data-variant=primary]").click();
      await page.waitForFunction(() => /Select at least one board/.test([...document.querySelectorAll("dialog[open]")].at(-1).textContent));
      assert.equal(await stored(), was);
      while (await page.locator("dialog[open]").count()) { await page.keyboard.press("Escape"); await page.waitForTimeout(200); }
    }

    // P1.1 & P1.2 & P2.1: Add menu on simple product, Add Board lists real PCB boards & Copies stepper creates multiple copies, Products stepper updates tab.state.build
    const beforeBuild = await page.evaluate(() => WaffleAssemblyUI.current()?.state?.build);
    await page.locator(".asm .asm-bar button[aria-label='Increase Products']").click();
    await page.waitForFunction(want => WaffleAssemblyUI.current()?.state?.build === want, beforeBuild + 1);
    const addMenuCheck = await page.evaluate(async () => {
      const tab = WaffleAssemblyUI.current();
      const beforeInsts = tab.state.model.instances.size;
      const p = tab.command("assembly-add-board");
      for (let i = 0; i < 60; i++) {
        const sel = document.querySelector("dialog[open] select[aria-label='Board or product']");
        if (sel && sel.options.length > 1) break;
        await new Promise(r => setTimeout(r, 40));
      }
      const dlg = document.querySelector("dialog[open]");
      const boardSel = dlg?.querySelector("select[aria-label='Board or product']");
      const boardOpts = [...(boardSel?.options || [])].map(o => [o.value, o.textContent]);
      const incCopies = dlg?.querySelector("button[aria-label='Increase Copies']");
      incCopies?.click();
      const addBtn = dlg?.querySelector("[data-variant=primary]");
      addBtn?.click();
      await p;
      const afterInsts = tab.state.model.instances.size;
      // Undo the 2 added boards in 1 step
      WaffleNavHost.act("undo");
      return {boardOpts, beforeInsts, afterInsts, afterUndo: WaffleAssembly.read(WaffleNavHost.project()).instances.size};
    });
    assert.ok(addMenuCheck.boardOpts.some(([v]) => v !== "@product"), "Add Board lists real PCB boards (not only Whole product): " + JSON.stringify(addMenuCheck.boardOpts));
    assert.equal(addMenuCheck.afterInsts, addMenuCheck.beforeInsts + 2, "Copies stepper (2) created 2 board instances");
    assert.equal(addMenuCheck.afterUndo, addMenuCheck.beforeInsts, "Added copies undone in 1 step");

    // A project that cannot be read is told in the dialog, and nothing of the project chosen before it can be added.
    {
      await page.evaluate(() => { window.__added = WaffleAssemblyUI.current().command("assembly-add-board"); });
      const add = page.locator("dialog[open] [data-variant=primary]"), project = page.locator("dialog[open] select[aria-label='Project']");
      await project.waitFor();
      // (Asked in one step: the form is drawn again as the project is read, so a select found a step earlier may be gone.)
      assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-label")), "Project", "the dialog starts at the project");
      const labelled = async name => ({label: (await project.locator("option").allInnerTexts()).find(o => o.startsWith(name))});
      await project.selectOption(await labelled("Card"));
      await page.waitForFunction(() => !document.querySelector("dialog[open] [data-variant=primary]").disabled);
      await shot(page, "23-add-board");
      await page.evaluate(() => {
        const host = window.WaffleHost;
        window.__host = {...host};
        host.folderOpenChild = async () => { throw Object.assign(Error("Child not found."), {code: "not-found"}); };
        host.linkRecentProjects = async () => [];
      });
      await project.selectOption(await labelled("Host"));
      await page.waitForFunction(() => document.querySelector("dialog[open] .ui-dialog-status")?.textContent.trim() && !/Reading/.test(document.querySelector("dialog[open] .ui-dialog-status").textContent));
      assert.equal(await add.isDisabled(), true, "the board of the project before is not added under the name of this one");
      await shot(page, "24-add-board-unread");
      await page.locator("dialog[open] button", {hasText: "Cancel"}).click();
      await page.evaluate(async () => { await window.__added; Object.assign(window.WaffleHost, window.__host); });
      // Contacts are chosen here as they are on a board.
      await page.evaluate(() => { const tab = WaffleAssemblyUI.current(); window.__added = tab.command("assembly-contacts", [...tab.state.model.sources.values()].find(s => s.name === "Host").id); });
      await page.locator("dialog[open] input[type=search]").waitFor();
      await shot(page, "25-contacts");
      await page.locator("dialog[open] button", {hasText: "Select none"}).click();
      await page.locator("dialog[open] [data-variant=primary]").click();
      await page.waitForFunction(() => /Include at least one contact/.test(document.querySelector("dialog[open]")?.textContent || ""));
      await page.locator("dialog[open] button", {hasText: "Cancel"}).click();
      await page.evaluate(() => window.__added);
    }

    // P2.1 + P1.2: Simple product Add menu exposes Add loose part… and Quantity stepper saves > 1
    await page.locator(".asm .asm-bar button", {hasText: /^Add$/}).click();
    const addPartMenuItem = page.locator(".menu-items button, [role=menuitem]", {hasText: "Add loose part"});
    await addPartMenuItem.waitFor({state: "visible"});
    const addPartRun = addPartMenuItem.click();
    await page.waitForSelector("dialog[open]");
    await page.locator("dialog[open] input[aria-label='Name']").fill("Standoff M3");
    await page.locator("dialog[open] button[aria-label='Increase Quantity']").click();
    await page.locator("dialog[open] [data-variant=primary]").click();
    await addPartRun;
    await page.waitForFunction(() => [...WaffleAssemblyUI.current().state.model.parts.values()].some(p => p.name === "Standoff M3"));
    const partQty = await page.evaluate(() => {
      const p = [...WaffleAssemblyUI.current().state.model.parts.values()].find(x => x.name === "Standoff M3");
      const q = p?.quantity;
      WaffleNavHost.act("undo");
      return q;
    });
    assert.equal(partQty, 2, "Add loose part Quantity stepper saved quantity === 2");

    // P1.7: Keyboard Undo/Redo (Meta+z / Control+z) works directly in the Assembly tab
    const keyUndoCheck = await page.evaluate(async () => {
      const tab = WaffleAssemblyUI.current();
      const m = [...tab.state.model.mates.values()][0];
      const orig = m.name;
      await tab.edit([{op: "set", id: m.id, values: {name: "KeyRenamed"}}]);
      document.querySelector(".asm .asm-stage canvas")?.focus();
      return {id: m.id, orig, after: tab.state.model.mates.get(m.id).name};
    });
    assert.equal(keyUndoCheck.after, "KeyRenamed");
    await page.keyboard.press(process.platform === "darwin" ? "Meta+z" : "Control+z");
    await page.waitForFunction(({id, orig}) => WaffleAssembly.read(WaffleNavHost.project()).mates.get(id)?.name === orig, keyUndoCheck);

    // P1.3: Clicking Waive… in the Assembly tab opens the real Waive dialog (no TypeError) and waives cleanly
    const waiveCheck = await page.evaluate(async () => {
      const tab = WaffleAssemblyUI.current();
      const m = [...tab.state.model.mates.values()][0];
      // Flip two pins on Bay 1 to trigger a real assembly.role-mismatch finding
      const flipped = m.pins.map((p, i) => i === 0 ? {...p, to: m.pins[1].to} : i === 1 ? {...p, to: m.pins[0].to} : p);
      await tab.edit([{op: "connect", id: m.id, name: m.name, from: m.from, to: m.to, pins: flipped, ...(m.harness && {harness: m.harness})}]);
      tab.choose(null);
      for (let i = 0; i < 60 && !tab.state.findings.active.some(f => !f.final); i++) await new Promise(r => setTimeout(r, 30));
      return {active: tab.state.findings.active.length};
    });
    assert.ok(waiveCheck.active >= 1, "Flipped wires produced active waivable assembly finding");
    const waiveBtn = page.locator(".asm .asm-detail button", {hasText: "Waive…"}).first();
    await waiveBtn.waitFor({state: "visible"});
    await waiveBtn.click();
    const waiveDlg = page.locator("dialog[open]");
    await waiveDlg.waitFor({state: "visible"});
    await waiveDlg.locator("textarea").fill("Verified by hand");
    await waiveDlg.locator("[data-variant=primary]").click();
    await waiveDlg.waitFor({state: "detached"});
    // The reason stands at the waived problem, and the waiver can be removed there.
    const waivedRow = page.locator(".asm-page:not([hidden]) .asm-detail .ui-row", {hasText: "Verified by hand"});
    await waivedRow.first().waitFor();
    await waivedRow.first().locator("button", {hasText: "Remove waiver"}).click();
    await page.waitForFunction(() => !WaffleNavHost.project().waivers?.list?.length && !WaffleAssemblyUI.current().state.findings.waived.length);
    await page.evaluate(() => { for (let i = 0; i < 3; i++) WaffleNavHost.act("undo"); }); // the removal, the waiver and the flip

    // Boards that touch have no lead, and no pair that goes through a part of it.
    {
      const bay = () => page.evaluate(() => { const m = [...WaffleAssembly.read(WaffleNavHost.project()).mates.values()].find(m => m.harness); return m && {id: m.id, name: m.name, via: m.pins.filter(p => p.via).length}; }), was = await bay(), dlg = page.locator("dialog[open]");
      assert.ok(was.via > 0);
      const edit = async () => { await page.evaluate(id => WaffleAssemblyUI.current().choose({kind: "mate", id}), was.id); await page.locator(".asm-page:not([hidden]) .asm-detail button", {hasText: "Edit…"}).click(); await dlg.waitFor(); };
      const row = () => page.evaluate(id => { const m = WaffleAssembly.read(WaffleNavHost.project()).mates.get(id); return [!!m.harness, m.pins.filter(p => p.via).length]; }, was.id);
      await edit();
      await dlg.locator("[data-key='conn-kind'] button", {hasText: "Touching"}).click();
      await dlg.locator("[data-variant=primary]").click(); await dlg.waitFor({state: "detached"});
      assert.deepEqual(await row(), [false, 0]);
      await page.evaluate(() => WaffleNavHost.act("undo"));
      await page.waitForFunction(id => !!WaffleAssemblyUI.current().state.model.mates.get(id).harness, was.id);
      // With a variant active the lead is changed for that variant, and the tab shows the lead that the variant has.
      const names = () => page.evaluate(id => { const m = WaffleAssembly.read(WaffleNavHost.project()).mates.get(id); return [m.harness.name, ...Object.values(m.choices || {}).map(c => c.harness?.name)]; }, was.id), [lead] = await names();
      const variant = await page.evaluate(async () => { await WaffleLazy.need("WaffleVariants"); let v; Waffle.editOrThrow(WaffleNavHost, () => { v = WaffleVariants.create(WaffleNavHost.project(), {name: "US"}); }, "New variant"); await WaffleAssemblyUI.current().switchVariant(v.id); return v.id; });
      await page.waitForFunction(id => WaffleAssemblyUI.current().state.variant?.id === id, variant);
      for (const name of ["Long lead", "Longer lead"]) {
        await edit();
        await dlg.locator("input[aria-label='Harness name']").fill(name);
        await dlg.locator("[data-variant=primary]").click(); await dlg.waitFor({state: "detached"});
        assert.deepEqual(await names(), [lead, name]);
        await page.waitForFunction(name => document.querySelector(".asm-page:not([hidden]) .asm-detail").textContent.includes(name), name);
      }
      await page.evaluate(() => { for (let i = 0; i < 9 && Waffle.variants.list(WaffleNavHost.project()).length; i++) WaffleNavHost.act("undo"); });
      await page.waitForFunction(() => !WaffleAssemblyUI.current().state.productVariants.length);
    }

    // P1.8 & P1.9: Connections search preserves focus across keystrokes; Tab strip ArrowRight preserves focus; background redraw preserves focused detail input
    await page.locator(".asm .ui-tab", {hasText: "Connections"}).click();
    const searchInput = page.locator(".asm .asm-find input");
    await searchInput.click();
    await page.keyboard.type("Bay");
    const searchState = await page.evaluate(() => {
      const inp = document.querySelector(".asm .asm-find input");
      return {value: inp?.value, focused: document.activeElement === inp};
    });
    assert.equal(searchState.value, "Bay", "Connections search kept all typed characters");
    assert.equal(searchState.focused, true, "Connections search kept focus after typing");
    await searchInput.fill("");

    // Tab strip keyboard navigation: focus Overview, press ArrowRight twice -> reaches Quantities without dropping focus to BODY
    await page.locator(".asm .ui-tab", {hasText: "Overview"}).focus();
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    const tabKeyState = await page.evaluate(() => ({
      view: WaffleAssemblyUI.current().state.view,
      activeTag: document.activeElement?.tagName,
      activeRole: document.activeElement?.getAttribute?.("role")
    }));
    assert.equal(tabKeyState.view, "quantities", "Two ArrowRight presses moved Overview -> Connections -> Quantities");
    assert.equal(tabKeyState.activeRole, "tab", "Focus stayed on the tab strip across view switches");
    await page.locator(".asm .ui-tab", {hasText: "Overview"}).click();

    // P2 (UI): Background redraw preserves focused detail input without prematurely committing half-typed edits
    await page.locator(".asm .asm-side .ui-row", {hasText: "Host"}).first().click();
    const instNameInput = page.locator(".asm .asm-detail input[aria-label='Name']");
    await instNameInput.waitFor({state: "visible"});
    await instNameInput.click();
    await page.keyboard.type("_DRAFT");
    const redrawPreserve = await page.evaluate(() => {
      WaffleChecks.publish("project", "assembly-space", [], x => x, {complete: true});
      const inp = document.querySelector(".asm .asm-detail input[aria-label='Name']");
      const hostInst = [...WaffleAssemblyUI.current().state.model.instances.values()].find(i => i.name.startsWith("Host"));
      return {focused: document.activeElement === inp, value: inp?.value, modelName: hostInst?.name};
    });
    assert.equal(redrawPreserve.focused, true, "Background redraw preserved focus on detail Name input");
    assert.equal(redrawPreserve.value, "Host_DRAFT", "Half-typed text preserved across background redraw");
    assert.equal(redrawPreserve.modelName, "Host", "Half-typed edit was NOT prematurely committed on background redraw");
    await page.keyboard.press("Escape");
    await page.evaluate(() => WaffleAssemblyUI.current().choose(null));

    // P2.3 & P2.2: Connect dialog Wires mode updates Through part dropdown after adding harness part; Table mode renders wire editor without fabricating nonexistent contacts
    const connectUiCheck = await page.evaluate(async () => {
      const tab = WaffleAssemblyUI.current();
      const p = tab.command("assembly-connect");
      await new Promise(r => setTimeout(r, 80));
      const dlg = document.querySelector("dialog[open]");
      const wiresSeg = [...dlg.querySelectorAll(".ui-segment")].find(b => b.textContent.trim() === "Wires");
      wiresSeg?.click();
      await new Promise(r => setTimeout(r, 60));
      const addHp = [...dlg.querySelectorAll("button")].find(b => b.textContent.includes("Add harness part"));
      addHp?.click();
      await new Promise(r => setTimeout(r, 40));
      const commentInp = dlg.querySelector("input[aria-label='Part comment']");
      if (commentInp) { commentInp.value = "4.7k"; commentInp.dispatchEvent(new Event("input", {bubbles: true})); }
      const viaOpts = [...(dlg.querySelector("select[aria-label='Through part']")?.options || [])].map(o => o.textContent);
      const tableSeg = [...dlg.querySelectorAll(".ui-segment")].find(b => b.textContent.trim() === "Table");
      tableSeg?.click();
      await new Promise(r => setTimeout(r, 60));
      const wireSelects = dlg.querySelectorAll(".asm-pin-scroll select").length;
      const cancel = [...dlg.querySelectorAll("button")].find(b => b.textContent.trim() === "Cancel");
      cancel?.click();
      await p;
      return {viaOpts, wireSelects};
    });
    assert.ok(connectUiCheck.viaOpts.includes("4.7k"), "Wires mode Through part dropdown updated immediately after adding harness part: " + JSON.stringify(connectUiCheck.viaOpts));
    assert.ok(connectUiCheck.wireSelects >= 2, "Table mode renders editable wire-mapping selects");

    // Regression: rebuilt K.segmented controls keep focus on the newly checked segment across ArrowRight/ArrowLeft in Add Board and Connect dialogs
    {
      const addP = page.evaluate(() => WaffleAssemblyUI.current().command("assembly-add-board"));
      await page.waitForSelector("dialog[open] [data-key='add-supply']");
      await page.locator("dialog[open] [data-key='add-supply'] button[aria-checked='true']").focus();
      const addSteps = [];
      for (const key of ["ArrowRight", "ArrowRight", "ArrowLeft"]) {
        await page.keyboard.press(key);
        addSteps.push(await page.evaluate(() => {
          const a = document.activeElement;
          return {text: a?.textContent?.trim(), checked: a?.getAttribute?.("aria-checked"), tabIndex: a?.tabIndex};
        }));
      }
      await page.locator("dialog[open] button", {hasText: "Cancel"}).click();
      await addP;
      assert.deepEqual(addSteps, [
        {text: "Bought", checked: "true", tabIndex: 0},
        {text: "Not supplied", checked: "true", tabIndex: 0},
        {text: "Bought", checked: "true", tabIndex: 0}
      ], "Add Board Supply segmented control cycles cleanly via ArrowRight/ArrowLeft");

      const connP = page.evaluate(() => WaffleAssemblyUI.current().command("assembly-connect"));
      await page.waitForSelector("dialog[open] [data-key='conn-kind']");
      await page.locator("dialog[open] [data-key='conn-kind'] button[aria-checked='true']").focus();
      const connSteps = [];
      for (let i = 0; i < 4; i++) {
        await page.keyboard.press("ArrowRight");
        connSteps.push(await page.evaluate(() => {
          const a = document.activeElement;
          return {text: a?.textContent?.trim(), checked: a?.getAttribute?.("aria-checked"), tabIndex: a?.tabIndex};
        }));
      }
      await page.locator("dialog[open] button", {hasText: "Cancel"}).click();
      await connP;
      assert.deepEqual(connSteps, [
        {text: "Wires", checked: "true", tabIndex: 0},
        {text: "Ribbon", checked: "true", tabIndex: 0},
        {text: "FFC", checked: "true", tabIndex: 0},
        {text: "Table", checked: "true", tabIndex: 0}
      ], "Connect Joined by segmented control cycles cleanly through all 5 options via ArrowRight");
    }

    // Regression: Add -> Publish connector… always opens "Publish a connector of this product" even when a PCB board is selected, pre-selecting that board
    {
      const hostInstId = await page.evaluate(() => {
        const tab = WaffleAssemblyUI.current();
        const hostInst = [...tab.state.model.instances.values()].find(i => i.name === "Host");
        tab.choose({kind: "instance", id: hostInst.id});
        return hostInst.id;
      });
      await page.locator(".asm .asm-bar [data-key='bar-add']").click();
      await page.locator(".menu-items button, [role=menuitem]", {hasText: "Publish connector"}).click();
      await page.waitForSelector("dialog[open]");
      const pubConnDlg = await page.evaluate(() => {
        const dlg = document.querySelector("dialog[open]");
        const sel = dlg?.querySelector("select[aria-label='Installed board']");
        return {
          text: dlg?.textContent || "",
          hasInstalledSelect: !!sel,
          selectedBoard: sel?.value || null
        };
      });
      await page.locator("dialog[open] button", {hasText: "Cancel"}).click();
      await page.waitForFunction(() => !document.querySelector("dialog[open]"));
      assert.ok(pubConnDlg.text.includes("Publish connector · "), "Opened the Publish connector dialog of the product while PCB board was selected");
      assert.equal(pubConnDlg.text.includes("Product-side contacts"), false, "Did not open child-board Product-side contacts dialog");
      assert.equal(pubConnDlg.hasInstalledSelect, true, "Installed board dropdown is present");
      assert.equal(pubConnDlg.selectedBoard, hostInstId, "Installed board dropdown pre-selected the chosen PCB board instance");
    }

    // P1 (UI) ARIA audit: zero nested buttons, zero role="option" inside role="list", zero unlabelled toolbars/listboxes
    const ariaAudit = await page.evaluate(() => ({
      nestedButtons: document.querySelectorAll(".asm button button").length,
      orphanOptions: document.querySelectorAll('.asm [role="list"] > [role="option"]').length,
      unlabelledToolbars: [...document.querySelectorAll('.asm [role="toolbar"]')].filter(el => !el.getAttribute("aria-label") && !el.getAttribute("aria-labelledby")).length,
      unlabelledListboxes: [...document.querySelectorAll('.asm [role="listbox"]')].filter(el => !el.getAttribute("aria-label") && !el.getAttribute("aria-labelledby")).length,
      treeFocusStops: document.querySelectorAll('.asm [role="tree"] [role="treeitem"][tabindex="0"]').length
    }));
    assert.equal(ariaAudit.nestedButtons, 0, "Zero nested <button> inside <button>");
    assert.equal(ariaAudit.orphanOptions, 0, "Zero role=option inside role=list");
    assert.equal(ariaAudit.unlabelledToolbars, 0, "Every toolbar has an accessible name");
    assert.equal(ariaAudit.unlabelledListboxes, 0, "Every listbox has an accessible name");
    assert.ok(ariaAudit.treeFocusStops >= 1, "Sidebar tree has roving tabindex=0 stop");

    // P3-3 Regression: Copy pairing pre-fills unused connectors (Bay 2/3/4 instead of Bay 1) and honors per-target checkboxes
    const copyPairCheck = await page.evaluate(async () => {
      const tab = WaffleAssemblyUI.current();
      const mates = [...tab.state.model.mates.values()].sort((a, b) => a.name.localeCompare(b.name));
      const bay1 = mates[0], others = mates.slice(1);
      await tab.edit(others.map(m => ({op: "remove", id: m.id})));
      tab.choose({kind: "mate", id: bay1.id});
      const p = tab.command("assembly-copy-pairing");
      await new Promise(r => setTimeout(r, 100));
      const dlg = document.querySelector("dialog[open]");
      const fromLabels = [...(dlg?.querySelectorAll("select[aria-label='From connector']") || [])].map(s => s.options[s.selectedIndex]?.textContent?.trim());
      const cbs = [...(dlg?.querySelectorAll("input[type=checkbox]") || [])];
      // Uncheck the last target so only 2 of 3 are created
      if (cbs.length >= 3) cbs[2].click();
      dlg?.querySelector("[data-variant=primary]")?.click();
      await p;
      const afterCount = tab.state.model.mates.size;
      WaffleNavHost.act("undo"); // undo copy_pairing
      WaffleNavHost.act("undo"); // undo remove others
      return {fromLabels, cbCount: cbs.length, afterCount};
    });
    assert.deepEqual(copyPairCheck.fromLabels, ["Bay 2", "Bay 3", "Bay 4"], "P3-3: Copy pairing pre-fills unused connectors Bay 2, Bay 3, Bay 4 instead of Bay 1");
    assert.equal(copyPairCheck.cbCount, 3, "P3-3: Copy pairing renders include checkbox per target");
    assert.equal(copyPairCheck.afterCount, 3, "P3-3: Unchecking 1 of 3 targets creates only 2 new pairings (total 3)");

    // Test 1 undo step on an edit (renaming a bay)
    const undoCheck = await page.evaluate(async () => {
      const tab = WaffleAssemblyUI.current();
      const m = [...tab.state.model.mates.values()][0];
      const orig = m.name;
      await tab.edit([{op: "set", id: m.id, values: {name: "Renamed Bay"}}]);
      const after = tab.state.model.mates.get(m.id).name;
      WaffleNavHost.act("undo");
      const undone = WaffleAssembly.read(WaffleNavHost.project()).mates.get(m.id).name;
      return {orig, after, undone};
    });
    assert.equal(undoCheck.after, "Renamed Bay");
    assert.equal(undoCheck.undone, undoCheck.orig, "Edit reverted in 1 undo step");

    // P1-8 Regression: Cancelling Save ZIP in Release dialog MUST abort cleanly without freezing, pinning, or recording release!
    await page.evaluate(() => {
      window.__savedExportFn = WaffleNavHost.exportFile;
      WaffleNavHost.exportFile = async () => false;
    });
    const cancelRelRun = page.evaluate(() => WaffleAssemblyUI.current().command("assembly-release"));
    cancelRelRun.catch(() => {});
    await page.waitForSelector("dialog[open]");
    await page.waitForFunction(() => {
      const dlg = document.querySelector("dialog[open]");
      return dlg && !(dlg.textContent || "").includes("Checking…");
    });
    // Expand progressive-disclosure "Pass with a reason…" inputs if present
    const passBtnsCancel = page.locator("dialog[open] button", {hasText: "Pass with a reason…"});
    while (await passBtnsCancel.count() > 0) await passBtnsCancel.first().click();
    const cancelReasonInputs = page.locator("dialog[open] .asm-reason input");
    for (let i = 0; i < await cancelReasonInputs.count(); i++) await cancelReasonInputs.nth(i).fill("Cancel test");
    await page.waitForFunction(() => {
      const btn = document.querySelector("dialog[open] [data-variant=primary]");
      return btn && !btn.disabled && /Release/i.test(btn.textContent || "");
    });
    await page.locator("dialog[open] [data-variant=primary]").click();
    await page.waitForTimeout(250);
    const afterSaveCancel = await page.evaluate(() => {
      WaffleNavHost.exportFile = window.__savedExportFn;
      const p = WaffleNavHost.project();
      return {
        dlgStillOpen: !!document.querySelector("dialog[open]"),
        releases: (p.releases || []).length,
        locked: WaffleRevisionRecord.locked(p),
        waivers: (p.waivers?.list || []).length
      };
    });
    // The checks were made of the product as it was, so one that changed meanwhile is not released with them.
    assert.equal(afterSaveCancel.dlgStillOpen, true);
    await page.evaluate(() => { const tab = WaffleAssemblyUI.current(), [id] = tab.state.model.mates.keys(); return tab.apply([{op: "set", id, values: {name: "Meanwhile"}}]); });
    await page.locator("dialog[open] [data-variant=primary]").click();
    await page.waitForFunction(() => /changed while this window was open/.test(document.querySelector("dialog[open]")?.textContent));
    assert.equal(await page.evaluate(() => (WaffleNavHost.project().releases || []).length), 0);
    await page.locator("dialog[open] button", {hasText: "Cancel"}).click();
    await cancelRelRun;
    await page.evaluate(() => WaffleNavHost.act("undo"));
    assert.equal(afterSaveCancel.releases, 0, "Cancelling Save ZIP did NOT record a release");
    assert.equal(afterSaveCancel.locked, false, "Cancelling Save ZIP did NOT freeze the revision");
    assert.equal(afterSaveCancel.waivers, 0, "Cancelling Save ZIP did NOT persist draft waivers");

    // Test real Release execution on Draft 649 WITH a real Format-2 host.designFiles(override)
    // (shared findings + draft waivers before freeze + finish + apply + checkWorkingRelease + .zip with .step)
    await page.evaluate(() => {
      window.__exportedFiles.length = 0;
      window.__origDesignFiles = WaffleNavHost.designFiles;
      window.__designFilesOverrides = [];
      WaffleNavHost.designFiles = async (override = {}) => {
        window.__designFilesOverrides.push(JSON.parse(JSON.stringify(override)));
        const merged = {...Waffle.clone(WaffleNavHost.project()), ...override};
        const conv = WaffleFormat2Model.fromEditor(merged);
        return {manifestPath: conv.manifestPath, files: conv.files.map(({path, file}) => ({path, bytes: WaffleFormat2.serialize(file)})), refs: [], payloads: []};
      };
    });
    const relRun = page.evaluate(() => WaffleAssemblyUI.current().command("assembly-release"));
    relRun.catch(() => {});
    await page.waitForSelector("dialog[open]");
    await page.waitForFunction(() => {
      const dlg = document.querySelector("dialog[open]");
      return dlg && !(dlg.textContent || "").includes("Checking…");
    });
    const passBtns649 = page.locator("dialog[open] button", {hasText: "Pass with a reason…"});
    while (await passBtns649.count() > 0) await passBtns649.first().click();
    const reasonInputs = page.locator("dialog[open] .asm-reason input");
    const reasonCount = await reasonInputs.count();
    for (let i = 0; i < reasonCount; i++) await reasonInputs.nth(i).fill("Verified spacing for prototype build");
    await page.waitForFunction(() => {
      const btn = document.querySelector("dialog[open] [data-variant=primary]");
      return btn && !btn.disabled && /Release/i.test(btn.textContent || "");
    });
    await page.locator("dialog[open] [data-variant=primary]").click();
    await relRun;
    const relDone649 = await page.evaluate(() => {
      WaffleNavHost.designFiles = window.__origDesignFiles;
      const p = WaffleNavHost.project();
      const zipFile = window.__exportedFiles.find(x => x.name.endsWith(".zip"));
      const entries = [];
      if (zipFile?.raw) {
        const u = zipFile.raw, dv = new DataView(u.buffer, u.byteOffset, u.byteLength), td = new TextDecoder();
        for (let i = 0; i + 30 <= u.length; ) {
          if (dv.getUint32(i, true) === 0x04034b50) {
            const comp = dv.getUint32(i + 18, true), nLen = dv.getUint16(i + 26, true), eLen = dv.getUint16(i + 28, true);
            entries.push(td.decode(u.subarray(i + 30, i + 30 + nLen)));
            i += 30 + nLen + eLen + comp;
          } else i++;
        }
      }
      const frozenEntry = WaffleRevisionStore.find(p, p.revision?.id);
      const frozenDesign = frozenEntry ? WaffleRevisionStore.designOf(p, frozenEntry.id) : null;
      const matchesDesign = frozenDesign ? WaffleRevisionStore.matchesDesign(p, frozenDesign) : true;
      let checkWorkingOk = true, checkWorkingErr = null;
      try { if (frozenEntry) WaffleRevisionStore.checkWorkingRelease(p); }
      catch (e) { checkWorkingOk = false; checkWorkingErr = e.message; }
      return {releases: (p.releases || []).length, hasBuildRec: (p.releases || []).some(r => r?.build?.format === "waffle-build-1"),
        matchesDesign, checkWorkingOk, checkWorkingErr, overridesPassed: window.__designFilesOverrides.length,
        waivers: (p.waivers?.list || []).length, zipName: zipFile?.name, entries};
    });
    assert.equal(relDone649.hasBuildRec, true, "Release recorded waffle-build-1 in project.releases");
    assert.equal(relDone649.matchesDesign, true, "Frozen revision matchesDesign === true after draft waivers before freeze with real Format-2 designFiles(override)");
    assert.equal(relDone649.checkWorkingOk, true, "checkWorkingRelease passes on released Draft 649: " + relDone649.checkWorkingErr);
    assert.ok(relDone649.overridesPassed >= 1, "Release dialog invoked host.designFiles(override)");
    assert.ok(relDone649.entries.some(n => n.endsWith("assembly.json")), "Release ZIP contains assembly.json");
    assert.ok(relDone649.entries.some(n => n.endsWith("Connections.csv")), "Release ZIP contains Connections.csv");
    assert.ok(relDone649.entries.some(n => n.endsWith("Quantities.csv")), "Release ZIP contains Quantities.csv");
    assert.ok(relDone649.entries.some(n => n.endsWith(".step")), "Release ZIP contains whole-product STEP file");

    // Regression: closing the Assembly tab must NOT break WaffleAssemblyLive.check() or stick status at "Checking…"
    const afterTabClose = await page.evaluate(async () => {
      WaffleDocViews.close("assembly");
      const res = await WaffleAssemblyLive.check({host: WaffleNavHost, isCurrent: () => true});
      return {ok: !!(res && res.report), status: WaffleAssemblyLive.status()};
    });
    assert.equal(afterTabClose.ok, true, "WaffleAssemblyLive.check() succeeds after closing the Assembly tab");
    assert.notEqual(afterTabClose.status, "Checking…", "Live status is not stuck at Checking… after closing the Assembly tab");

    // Regression: Release dialog on a product with an obsolete uninstalled child source waives ladderFindings before freeze()
    // so frozen snapshot matches live design (matchesDesign === true & checkWorkingRelease passes) with real Format-2 designFiles(override).
    await page.evaluate(async ({product, folders}) => {
      window.__exportedFiles.length = 0;
      window.__installFolderHost(folders);
      await WaffleNavHost.replaceProject(product, {force: true, dirty: false});
      await WaffleAssemblyUI.open(WaffleNavHost);
    }, {product: obsDemo.product, folders: obsFolders});
    await page.waitForFunction(() => WaffleAssemblyUI.current()?.state?.report != null);
    await page.evaluate(() => {
      window.__origDesignFilesObs = WaffleNavHost.designFiles;
      WaffleNavHost.designFiles = async (override = {}) => {
        const merged = {...Waffle.clone(WaffleNavHost.project()), ...override};
        const conv = WaffleFormat2Model.fromEditor(merged);
        return {manifestPath: conv.manifestPath, files: conv.files.map(({path, file}) => ({path, bytes: WaffleFormat2.serialize(file)})), refs: [], payloads: []};
      };
    });
    const obsRelRun = page.evaluate(() => WaffleAssemblyUI.current().command("assembly-release"));
    obsRelRun.catch(() => {});
    await page.waitForSelector("dialog[open]");
    await page.waitForFunction(() => {
      const dlg = document.querySelector("dialog[open]");
      return dlg && !(dlg.textContent || "").includes("Checking…") && (dlg.textContent || "").includes("Obsolete revisions");
    });
    const obsPassBtns = page.locator("dialog[open] button", {hasText: "Pass with a reason…"});
    while (await obsPassBtns.count() > 0) await obsPassBtns.first().click();
    const obsReasonInputs = page.locator("dialog[open] .asm-reason input");
    const obsReasonCount = await obsReasonInputs.count();
    assert.ok(obsReasonCount >= 1, "Obsolete uninstalled child gate rendered waiver reason input after clicking Pass with a reason…");
    for (let i = 0; i < obsReasonCount; i++) await obsReasonInputs.nth(i).fill("Obsolete uninstalled child accepted for Rev A");
    await page.waitForFunction(() => {
      const btn = document.querySelector("dialog[open] [data-variant=primary]");
      return btn && !btn.disabled && /Release/i.test(btn.textContent || "");
    });
    await page.locator("dialog[open] [data-variant=primary]").click();
    await obsRelRun;
    const obsRelResult = await page.evaluate(() => {
      WaffleNavHost.designFiles = window.__origDesignFilesObs;
      const p = WaffleNavHost.project();
      const frozenEntry = WaffleRevisionStore.find(p, p.revision?.id);
      const frozenDesign = frozenEntry ? WaffleRevisionStore.designOf(p, frozenEntry.id) : null;
      const matchesDesign = frozenDesign ? WaffleRevisionStore.matchesDesign(p, frozenDesign) : false;
      let checkWorkingOk = true, checkWorkingErr = null;
      try { if (frozenEntry) WaffleRevisionStore.checkWorkingRelease(p); }
      catch (e) { checkWorkingOk = false; checkWorkingErr = e.message; }
      return {
        liveWaivers: (p.waivers?.list || []).length,
        hasObsWaiver: (p.waivers?.list || []).some(w => w.check === "assembly.child-obsolete"),
        frozenWaivers: (frozenDesign?.waivers?.list || []).length,
        matchesDesign, checkWorkingOk, checkWorkingErr
      };
    });
    assert.equal(obsRelResult.hasObsWaiver, true, "Uninstalled obsolete child waiver persisted on live project");
    assert.equal(obsRelResult.frozenWaivers, obsRelResult.liveWaivers, "Frozen snapshot contains the exact same waivers as live project");
    assert.equal(obsRelResult.matchesDesign, true, "Frozen revision matchesDesign === true with uninstalled obsolete child waiver");
    assert.equal(obsRelResult.checkWorkingOk, true, "checkWorkingRelease passes with uninstalled obsolete child waiver: " + obsRelResult.checkWorkingErr);

    console.log("PASS 2. Draft 649 real folderOpenChild, Overview, Face, Connections, Quantities (5x), 3D + Fit/Position, Export STEP, Review Update, Undo, real Release (with Format-2 designFiles + uninstalled obsolete child), and post-tab-close live check");

    // ------------------------------------------------------------------ 3. Nested product + Variants + Ribbon Cables + 3D + Release
    await page.evaluate(async ({product, folders}) => {
      WaffleDocViews.close("assembly");
      window.__installFolderHost(folders);
      const origOpen = WaffleAssemblySource.open;
      window.__readerHooks = {models: [], gateClearance: null, clearanceCalls: 0, posesCalls: 0};
      window.WaffleAssemblySource = {
        ...WaffleAssemblySource,
        open(h) {
          const r = origOpen(h);
          return Object.freeze({
            ...r,
            models(p, opts) { window.__readerHooks.models.push({use: opts?.use, variant: opts?.variant}); return r.models(p, opts); },
            ask(work, input, opts) {
              if (work === "assembly.clearance") {
                window.__readerHooks.clearanceCalls++;
                if (window.__readerHooks.gateClearance) {
                  const gate = window.__readerHooks.gateClearance;
                  window.__readerHooks.gateClearance = null;
                  return gate(() => r.ask(work, input, opts));
                }
              }
              if (work === "assembly.poses") window.__readerHooks.posesCalls++;
              return r.ask(work, input, opts);
            }
          });
        }
      };
      await WaffleNavHost.replaceProject(product, {force: true, dirty: false});
      await WaffleAssemblyUI.open(WaffleNavHost);
      window.WaffleAssemblySource = {...WaffleAssemblySource, open: origOpen};
    }, {product: nested.product, folders: nestedFolders});

    await page.waitForFunction(() => WaffleAssemblyUI.current()?.state?.report?.tree?.length >= 10);
    const nestedCheck = await page.evaluate(() => {
      const tab = WaffleAssemblyUI.current();
      const tabs = [...document.querySelectorAll(".asm .ui-tab")].map(b => b.textContent.trim());
      return {tabs, treeCount: tab.state.report.tree.length, variants: tab.state.productVariants.map(v => v.name), stats: {...window.__folderStats}};
    });
    assert.deepEqual(nestedCheck.tabs, ["Overview", "Connections", "Variants", "Quantities", "3D"], "Variants tab shown on product with variants");
    assert.deepEqual(nestedCheck.variants, ["Europe", "US", "Demo"]);
    assert.ok(nestedCheck.stats.childOpens >= 4, "Real multi-round folderOpenChild read nested product children");
    assert.ok(nestedCheck.stats.peakOpenGrants <= 1, "Nested load peak open grants <= 1");
    assert.equal(nestedCheck.stats.openGrants, 0, "Nested load left 0 open grants");

    // Switch active variant to Demo -> verify synced with Waffle.variants.current & Module 2 not installed
    await page.evaluate(demoId => WaffleAssemblyUI.current().switchVariant(demoId), nested.ids.demo);
    await page.waitForFunction(() => WaffleAssemblyUI.current()?.state?.variant?.name === "Demo" && WaffleAssemblyUI.current()?.state?.report != null);
    const demoState = await page.evaluate(() => ({
      activeName: Waffle.variants.current(WaffleNavHost.project())?.name,
      outRows: document.querySelectorAll(".asm .asm-side .asm-out").length
    }));
    assert.equal(demoState.activeName, "Demo", "Variant switch synced with project active variant");
    assert.ok(demoState.outRows >= 1, "Module 2 marked as Not installed (struck out) in Demo");
    await setTheme(page, "light");
    await shot(page, "06-nested-demo-overview-light");
    await setTheme(page, "dark");
    await shot(page, "07-nested-demo-overview-dark");

    // P2.4: Expand Module 1 ("Show inside") in Overview and capture screenshot
    await page.locator(".asm .asm-side .ui-row", {hasText: "Module 1"}).first().click();
    await page.locator(".asm .asm-detail button", {hasText: "Show inside"}).click();
    await page.waitForTimeout(150);
    await setTheme(page, "light");
    await shot(page, "07b-nested-expanded-overview-light");

    // Switch to Variants matrix view -> verify P1.9 initial tabbable cell & P1.5 sub-product variants dropdown (Lite)
    await page.locator(".asm .ui-tab", {hasText: "Variants"}).click();
    await page.waitForSelector(".asm [data-view=variants] .asm-table tbody tr");
    const varCheck = await page.evaluate(async () => {
      const tabbableInitially = document.querySelectorAll(".asm [data-view=variants] .asm-table td[tabindex='0']").length;
      const rows = [...document.querySelectorAll(".asm [data-view=variants] .asm-table tbody tr")];
      const mod3Row = rows.find(tr => tr.firstElementChild?.textContent?.trim() === "Module 3");
      // Click Module 3's US column cell (index 3: Item, Base, Europe, US)
      mod3Row?.children?.[3]?.click();
      for (let i = 0; i < 60; i++) {
        const sel = document.querySelector(".asm [data-view=variants] .asm-detail select[aria-label='Variant']");
        if (sel && [...sel.options].some(o => o.textContent.trim() === "Lite")) break;
        await new Promise(r => setTimeout(r, 40));
      }
      const sel = document.querySelector(".asm [data-view=variants] .asm-detail select[aria-label='Variant']");
      return {rows: rows.length, tabbableInitially, varOpts: [...(sel?.options || [])].map(o => o.textContent.trim())};
    });
    assert.ok(varCheck.rows >= 10, "Variants matrix renders all assembly items");
    assert.ok(varCheck.tabbableInitially >= 1, "Variants grid has an initially tabbable cell");
    assert.ok(varCheck.varOpts.includes("Lite"), "Sub-product Module 3 Variant select includes Lite: " + JSON.stringify(varCheck.varOpts));

    // Regression: Variants All/Changed rebuilt segmented control preserves focus on newly checked segment via ArrowRight/ArrowLeft
    await page.locator(".asm [data-view=variants] .ui-segmented button[aria-checked='true']").focus();
    await page.keyboard.press("ArrowRight");
    const varSegRight = await page.evaluate(() => {
      const a = document.activeElement;
      return {text: a?.textContent?.trim(), checked: a?.getAttribute?.("aria-checked"), tabIndex: a?.tabIndex};
    });
    assert.match(varSegRight.text || "", /^Changed/, "ArrowRight moved focus to Changed segment in Variants");
    assert.equal(varSegRight.checked, "true");
    assert.equal(varSegRight.tabIndex, 0);
    await page.keyboard.press("ArrowLeft");
    const varSegLeft = await page.evaluate(() => {
      const a = document.activeElement;
      return {text: a?.textContent?.trim(), checked: a?.getAttribute?.("aria-checked"), tabIndex: a?.tabIndex};
    });
    assert.match(varSegLeft.text || "", /^All/, "ArrowLeft moved focus back to All segment in Variants");
    assert.equal(varSegLeft.checked, "true");
    assert.equal(varSegLeft.tabIndex, 0);

    await setTheme(page, "light");
    await shot(page, "08-nested-variants-light");
    await setTheme(page, "dark");
    await shot(page, "09-nested-variants-dark");

    // Switch to Quantities view -> check per-variant columns
    await page.locator(".asm .ui-tab", {hasText: "Quantities"}).click();
    await page.waitForFunction(() => WaffleAssemblyUI.current()?.state?.quantities?.cables?.length >= 1);

    // Regression: Quantities One product / This build rebuilt segmented control preserves focus via ArrowRight
    await page.locator(".asm .ui-segmented[aria-label='Count for'] button[aria-checked='true']").focus();
    await page.keyboard.press("ArrowRight");
    const qtySeg1 = await page.evaluate(() => {
      const a = document.activeElement;
      return {text: a?.textContent?.trim(), checked: a?.getAttribute?.("aria-checked"), tabIndex: a?.tabIndex};
    });
    assert.equal(qtySeg1.text, "One product", "ArrowRight moved focus to One product in Quantities");
    assert.equal(qtySeg1.checked, "true");
    assert.equal(qtySeg1.tabIndex, 0);
    await page.keyboard.press("ArrowRight");
    const qtySeg2 = await page.evaluate(() => {
      const a = document.activeElement;
      return {text: a?.textContent?.trim(), checked: a?.getAttribute?.("aria-checked"), tabIndex: a?.tabIndex};
    });
    assert.equal(qtySeg2.text, "This build", "Second ArrowRight wrapped focus back to This build in Quantities");
    assert.equal(qtySeg2.checked, "true");
    assert.equal(qtySeg2.tabIndex, 0);

    // Blocker 4 regression: Quantities -> Build numbers… opens lightweight Build numbers dialog (NOT Release) and updates tab.state.build!
    {
      await page.locator(".asm button", {hasText: "Build numbers…"}).click();
      await page.waitForSelector("dialog[open]");
      const bnTitle = await page.evaluate(() => document.querySelector("dialog[open] .ui-dialog-title, dialog[open] h2")?.textContent?.trim() || "");
      assert.equal(bnTitle, "Build numbers", "Build numbers… opens lightweight Build numbers dialog instead of Release");
      await page.locator("dialog[open] button[aria-label^='Increase ']").first().click();
      await page.locator("dialog[open] [data-variant=primary]").click();
      await page.waitForFunction(() => !document.querySelector("dialog[open]"));
      const updatedBuild = await page.evaluate(() => WaffleAssemblyUI.current()?.state?.build);
      assert.ok(Array.isArray(updatedBuild) && updatedBuild.some(b => b.quantity === 2), "Build numbers updated tab.state.build directly: " + JSON.stringify(updatedBuild));
      // A variant that is not built stays so after an edit of the product, and in the dialog.
      const number = page.locator("dialog[open] input[aria-label='US products']"), openNumbers = async () => { await page.locator(".asm button", {hasText: "Build numbers…"}).click(); await number.waitFor(); };
      await openNumbers();
      await page.locator("dialog[open] button[aria-label='Decrease US products']").click();
      await page.locator("dialog[open] [data-variant=primary]").click();
      await page.waitForFunction(() => !document.querySelector("dialog[open]"));
      await page.evaluate(async id => { const tab = WaffleAssemblyUI.current(); await tab.edit([{op: "set", id, values: {name: "Reference again"}}]); await tab.refresh(); }, nested.ids.reference);
      assert.equal(await page.evaluate(us => WaffleAssemblyUI.current().state.build.find(b => b.variant === us).quantity, nested.ids.us), 0, "an edit does not build US again");
      await openNumbers();
      assert.equal(await number.inputValue(), "0");
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !document.querySelector("dialog[open]"));
      await page.evaluate(() => WaffleNavHost.act("undo"));
      // Restore count back to 1 for clean screenshots
      await page.evaluate(() => {
        const tab = WaffleAssemblyUI.current();
        tab.set({build: tab.state.productVariants.map(v => ({variant: v.id, quantity: 1}))});
      });
      await page.waitForFunction(() => WaffleAssemblyUI.current()?.state?.quantities != null);
    }

    // Beside the two docks the count of each build is whole in the font of the machine. The names of the parts share the room
    // that is left, so theirs is measured in one font: Linux has the widths of Arial as Liberation Sans.
    const cutQty = await page.evaluate(() => {
      const cells = [...document.querySelectorAll(".asm-quantities :is(th.is-number, td)")], root = document.documentElement.style;
      const cut = list => list.filter(c => {
        const text = document.createRange(), style = getComputedStyle(c); text.selectNodeContents(c);
        return text.getBoundingClientRect().width > c.getBoundingClientRect().width - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) + .1;
      }).map(c => c.textContent);
      const counts = cells.filter(c => c.matches("th")), names = cells.filter(c => /mains lead$/.test(c.textContent)), found = cut(counts);
      root.setProperty("--font-ui", 'Arial, "Liberation Sans"');
      try { return {counts: counts.length, names: names.length, cut: [...found, ...cut(names)]}; } finally { root.removeProperty("--font-ui"); }
    });
    assert.ok(cutQty.counts && cutQty.names, "Quantities shows the build counts and the mains leads");
    assert.deepEqual(cutQty.cut, [], "no build count and no short part name is cut");
    await setTheme(page, "light");
    await shot(page, "10-nested-quantities-light");

    // Select a ribbon cable (W1) -> verify laid-flat strip SVG renders inside compact 2-column .ui-cad-well & Edit… works + Blocker 2 live cable preview!
    await page.locator(".asm .ui-tab", {hasText: "Overview"}).click();
    await page.locator(".asm .asm-side .ui-row", {hasText: "W1"}).click();
    await page.waitForSelector(".asm .asm-detail .asm-svg");
    const stripAndEditCheck = await page.evaluate(async () => {
      const well = document.querySelector(".asm .asm-detail .ui-cad-well.asm-strip-well");
      const wellW = well ? well.getBoundingClientRect().width : 0;
      const editBtn = [...document.querySelectorAll(".asm .asm-detail button")].find(b => b.textContent.trim() === "Edit…");
      editBtn?.click();
      await new Promise(r => setTimeout(r, 250));
      const dlg = document.querySelector("dialog[open]");
      const lenVal = dlg?.querySelector("input[aria-label='Length']")?.value || "";
      const endConns = [...(dlg?.querySelectorAll("select[aria-label$='connector']") || [])].map(s => [...s.options].map(o => o.textContent));
      const svgBefore = dlg?.querySelector(".asm-strip-well svg")?.textContent || "";
      const wireCountBefore = dlg?.querySelectorAll(".asm-strip-well svg line.asm-svg-wire").length || 0;
      // Blocker 2 + P1-1: flip Pin 1 to "Other edge" and wait for real WaffleAssemblyCable live preview to update pin order & highlight faults without duplicating 5x!
      const otherEdgeBtn = [...(dlg?.querySelectorAll(".ui-segment") || [])].find(b => b.textContent.trim() === "Other edge");
      otherEdgeBtn?.click();
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 30));
        if ((dlg?.querySelector(".asm-strip-well svg")?.textContent || "") !== svgBefore) break;
      }
      const svgAfter = dlg?.querySelector(".asm-strip-well svg")?.textContent || "";
      const wireCountAfter = dlg?.querySelectorAll(".asm-strip-well svg line.asm-svg-wire").length || 0;
      const faultLinesAfter = dlg?.querySelectorAll(".asm-strip-well svg [data-state='fault']").length || 0;
      const dlgRect = dlg?.getBoundingClientRect();
      const footRect = dlg?.querySelector(".ui-dialog-foot, footer")?.getBoundingClientRect();
      const noticeEl = dlg?.querySelector(".ui-notice");
      const noticeRect = noticeEl?.getBoundingClientRect();
      const noticeVisible = !!(noticeRect && dlgRect && noticeRect.height > 0 && noticeRect.bottom <= (footRect ? footRect.top + 2 : dlgRect.bottom + 2));
      // Restore Pin 1 to "Marked edge" before saving rename
      const markedEdgeBtn = [...(dlg?.querySelectorAll(".ui-segment") || [])].find(b => b.textContent.trim() === "Marked edge");
      markedEdgeBtn?.click();
      await new Promise(r => setTimeout(r, 80));
      const nameIn = dlg?.querySelector("input[aria-label='Run name']");
      if (nameIn) { nameIn.value = "W1-Edited"; nameIn.dispatchEvent(new Event("input", {bubbles: true})); }
      const saveBtn = dlg?.querySelector("[data-variant=primary]");
      saveBtn?.click();
      for (let i = 0; i < 60 && document.querySelector("dialog[open]"); i++) await new Promise(r => setTimeout(r, 30));
      const closed = !document.querySelector("dialog[open]");
      const tab = WaffleAssemblyUI.current();
      const run = [...tab.state.model.runs.values()].find(r => r.name === "W1-Edited");
      const cable = run ? tab.state.model.cables.get(run.cable) : null;
      const endsKept = cable?.ends?.map(e => ({along: e.along, face: e.face, stripe: e.stripe})) || [];
      WaffleNavHost.act("undo");
      return {wellW, lenVal, endConns, svgBefore, svgAfter, wireCountBefore, wireCountAfter, faultLinesAfter, noticeVisible, closed, renamed: !!run, endsKept};
    });
    assert.ok(stripAndEditCheck.wellW > 0 && stripAndEditCheck.wellW <= 400, "Cable strip well is compact (width=" + stripAndEditCheck.wellW + ")");
    assert.notEqual(stripAndEditCheck.lenVal, "", "Edit 2-end cable run pre-populated Length value");
    assert.equal(stripAndEditCheck.wireCountBefore, 10, "P1-1: Edit W1 (shared RC10) preview renders exactly 10 wires, not 50");
    assert.equal(stripAndEditCheck.wireCountAfter, 10, "P1-1: Flipped W1 preview keeps 10 wires (not 50)");
    assert.notEqual(stripAndEditCheck.svgAfter, stripAndEditCheck.svgBefore, "Blocker 2: flipping Pin 1 immediately updated live cable preview pin order");
    assert.ok(stripAndEditCheck.faultLinesAfter > 0, "Blocker 2: flipped cable highlighted mismatches in red (faultLines=" + stripAndEditCheck.faultLinesAfter + ")");
    assert.equal(stripAndEditCheck.noticeVisible, true, "P1-1: Flipped cable fault notice stays visible on-screen inside dialog");
    assert.ok(stripAndEditCheck.endConns.every(opts => opts.length > 0), "Sub-product connector selects populated in Edit connection: " + JSON.stringify(stripAndEditCheck.endConns));
    assert.equal(stripAndEditCheck.closed, true, "Editing cable run saved cleanly and closed dialog");
    assert.equal(stripAndEditCheck.renamed, true, "Cable run renamed cleanly via set_cable + connect_cable");
    assert.ok(stripAndEditCheck.endsKept.every(e => e.along != null && e.face && e.stripe), "along/face/stripe preserved: " + JSON.stringify(stripAndEditCheck.endsKept));

    // P2.6: Status bar does NOT overflow horizontally on nested Instrument (long assembly diagnostic stays out of status bar overflow)
    const sbCheck = await page.evaluate(() => {
      const sb = document.querySelector(".statusbar");
      const tool = document.getElementById("tool-value");
      return {scrollW: sb?.scrollWidth || 0, clientW: sb?.clientWidth || 0, toolW: tool?.getBoundingClientRect()?.width || 0};
    });
    assert.ok(sbCheck.scrollW <= sbCheck.clientW + 2, `Status bar does not overflow (${sbCheck.scrollW} <= ${sbCheck.clientW})`);
    assert.ok(sbCheck.toolW >= 24, "Select tool readout not crushed (width=" + sbCheck.toolW + ")");
    await setTheme(page, "dark");
    await shot(page, "11-nested-cable-strip-dark");

    // Switch to 3D view on nested product (placed nested modules + routed ribbon cables + shared meshes)
    await page.evaluate(euId => WaffleAssemblyUI.current().switchVariant(euId), nested.ids.europe);
    await page.waitForFunction(() => WaffleAssemblyUI.current()?.state?.variant?.name === "Europe" && WaffleAssemblyUI.current()?.state?.report != null);

    // P1-2 Regression: Connect dialog FFC on incompatible 2-row IDC headers (Europe: Module 1 & Module 2 installed) clears stale Touching SVG and renders warning notice
    const ffcRejectCheck = await page.evaluate(async () => {
      const tab = WaffleAssemblyUI.current();
      const p = tab.command("assembly-connect");
      await new Promise(r => setTimeout(r, 80));
      const dlg = document.querySelector("dialog[open]");
      const ffcSeg = [...(dlg?.querySelectorAll(".ui-segment") || [])].find(b => b.textContent.trim() === "FFC");
      ffcSeg?.click();
      await new Promise(r => setTimeout(r, 80));
      const otherFace = [...(dlg?.querySelectorAll(".ui-segment") || [])].find(b => b.textContent.trim() === "Other face");
      otherFace?.click();
      for (let i = 0; i < 40; i++) {
        await new Promise(r => setTimeout(r, 30));
        if (dlg?.querySelector(".ui-notice[data-tone='warning']")) break;
      }
      const warnText = dlg?.querySelector(".ui-notice[data-tone='warning']")?.textContent?.trim() || "";
      const staleSvgs = dlg?.querySelectorAll(".asm-dlg-two > :last-child svg.asm-svg").length || 0;
      const cancel = [...(dlg?.querySelectorAll("button") || [])].find(b => b.textContent.trim() === "Cancel");
      cancel?.click();
      await p;
      return {warnText, staleSvgs};
    });
    assert.equal(ffcRejectCheck.staleSvgs, 0, "P1-2: Preview rejection cleared stale Touching SVG");
    assert.match(ffcRejectCheck.warnText, /ways|pitch|connector/i, "P1-2: Preview rejection displays warning notice explaining why FFC preview failed: " + ffcRejectCheck.warnText);
    await page.locator(".asm .ui-tab", {hasText: "3D"}).click();
    await page.waitForSelector(".asm-3d canvas");
    await page.waitForFunction(() => {
      const c = document.querySelector(".asm-3d canvas");
      return c && c.width > 0 && c.height > 0 && WaffleAssemblyUI.current()?.state?.fit != null;
    });
    // P2-2 Regression: 10-way cable strip (W1) in 3D view does not clip 'This face' at the bottom
    const strip3dCheck = await page.evaluate(() => {
      const det = document.querySelector(".asm-page[data-view='3d'] .asm-detail");
      const svg = det?.querySelector(".asm-strip-well svg");
      const dr = det?.getBoundingClientRect(), sr = svg?.getBoundingClientRect();
      return {
        hasSvg: !!svg,
        unclipped: !!(dr && sr && sr.bottom <= dr.bottom + 2),
        detScrollH: det?.scrollHeight || 0,
        detClientH: det?.clientHeight || 0
      };
    });
    assert.equal(strip3dCheck.hasSvg, true, "W1 cable strip rendered in 3D detail pane");
    assert.equal(strip3dCheck.unclipped, true, "P2-2: 3D 10-way cable strip 'This face' is not clipped at bottom (" + JSON.stringify(strip3dCheck) + ")");
    await setTheme(page, "light");
    await shot(page, "12-nested-3d-light");
    await setTheme(page, "dark");
    await shot(page, "13-nested-3d-dark");

    // Finding 1 & 11: UI Export › Product 3D (.step)… requests use: "step" with active variant and exports variant-qualified filename!
    await page.evaluate(() => {
      window.__exportedFiles.length = 0;
      window.__readerHooks.models.length = 0;
    });
    await page.locator(".asm .asm-bar button", {hasText: "Export"}).click();
    await page.locator(".ui-menu button, [role=menuitem]", {hasText: "Product 3D (.step)"}).click();
    await page.waitForFunction(() => window.__exportedFiles.some(x => x.name.endsWith(".step")));
    const uiStepExport = await page.evaluate(() => ({
      modelCalls: [...window.__readerHooks.models],
      stepName: window.__exportedFiles.find(x => x.name.endsWith(".step"))?.name
    }));
    assert.ok(uiStepExport.modelCalls.some(c => c.use === "step" && c.variant === nested.ids.europe), "Export Product 3D (.step) requests use:'step' with active variant: " + JSON.stringify(uiStepExport.modelCalls));
    assert.equal(uiStepExport.stepName, "Instrument (Europe).step", "Exported STEP filename includes active variant name");

    // Finding 3: Stale in-flight fetch("fit") / fetch("poses") is invalidated after placement edit so collisions are never missed and banners never stay stale!
    const staleFitCheck = await page.evaluate(async () => {
      const tab = WaffleAssemblyUI.current();
      const ids = [...tab.state.model.instances.keys()];
      const aId = ids[0], bId = ids[1];
      // Clear B's pose first so we start with A placed, B unplaced.
      await tab.edit([{op: "place", instance: bId, pose: null}]);
      for (let i = 0; i < 60 && !tab.state.fit; i++) await new Promise(r => setTimeout(r, 25));
      let releaseFirst = null;
      window.__readerHooks.clearanceCalls = 0;
      window.__readerHooks.gateClearance = run => new Promise(resolve => { releaseFirst = () => run().then(resolve); });
      const firstFit = tab.need("fit", {force: true});
      for (let i = 0; i < 40 && !releaseFirst; i++) await new Promise(r => setTimeout(r, 15));
      // While firstFit is still in-flight (pre-edit, B unplaced), place B into direct collision with A!
      const aPose = tab.state.model.instances.get(aId).pose;
      await tab.edit([{op: "place", instance: bId, pose: {datum: null, on: null, at: [...(aPose?.at || [0, 0, 0])], turn: [0, 0, 0]}}]);
      releaseFirst?.();
      await firstFit;
      // Wait for the post-edit clearance to settle.
      for (let i = 0; i < 80 && (!tab.state.fit || window.__readerHooks.clearanceCalls < 2); i++) await new Promise(r => setTimeout(r, 25));
      return {
        clearanceCalls: window.__readerHooks.clearanceCalls,
        hasCollision: (tab.state.fit?.findings || []).some(f => f.kind === "boards-collide"),
        staleDiag: (tab.state.findings?.diagnostics || []).some(d => /has no position/i.test(d.text || ""))
      };
    });
    assert.ok(staleFitCheck.clearanceCalls >= 2, "in-flight fit was NOT reused after placement edit (calls=" + staleFitCheck.clearanceCalls + ")");
    assert.equal(staleFitCheck.hasCollision, true, "post-edit collision detected after superseding stale in-flight fit");
    assert.equal(staleFitCheck.staleDiag, false, "no stale 'has no position' diagnostic banner remains");

    // Open Release dialog on nested product -> inspect Checks, Builds, & Whole product tree + P2-3 (actual board orders) + P2.5 (0-product disabled & freeze checkbox label)
    await setTheme(page, "light");
    // Ensure tab.state.quantities is NOT cached so P2-3 proves Release computes board orders independently
    await page.evaluate(() => { const tab = WaffleAssemblyUI.current(); tab.state.quantities = null; });
    const relPromise = page.evaluate(() => WaffleAssemblyUI.current().command("assembly-release"));
    await page.waitForSelector("dialog[open]");
    await page.waitForFunction(() => {
      const dlg = document.querySelector("dialog[open]");
      return dlg && !(dlg.textContent || "").includes("Checking…") && /board order/i.test(dlg.textContent || "");
    });
    await shot(page, "14-nested-release-light");
    await setTheme(page, "dark");
    await shot(page, "15-nested-release-dark");
    const releaseCheck = await page.evaluate(async () => {
      const dlg = document.querySelector("dialog[open]");
      const text = dlg?.textContent || "";
      const orphanOpts = dlg ? dlg.querySelectorAll('[role="option"]').length : 0;
      const checkDots = [...(dlg?.querySelectorAll(".asm-checks-list [role=listitem] .ui-dot") || [])].map(d => d.dataset.tone);
      const firstWarnIdx = checkDots.indexOf("warning"), lastDangerIdx = checkDots.lastIndexOf("danger");
      const hasPassBtn = [...(dlg?.querySelectorAll("button") || [])].some(b => b.textContent.trim() === "Pass with a reason…");
      const hasProjectIcon = !!dlg?.querySelector("use[href='#i-project']");
      const buildSummaryInitial = [...(dlg?.querySelectorAll(".asm-dlg-two > :last-child .ui-status-line") || [])].map(s => s.textContent.trim()).find(s => /product/i.test(s)) || "";
      // P2-3: Step US down to 0 -> board orders should update dynamically from 5 to 4 (2 products, 4 board orders)
      dlg?.querySelector("button[aria-label='Decrease US products']")?.click();
      for (let i = 0; i < 60; i++) {
        await new Promise(r => setTimeout(r, 30));
        const cur = [...(dlg?.querySelectorAll(".asm-dlg-two > :last-child .ui-status-line") || [])].map(s => s.textContent.trim()).find(s => /product/i.test(s)) || "";
        if (cur.includes("2 products") && cur.includes("4 board orders")) break;
      }
      const buildSummaryAfterStep = [...(dlg?.querySelectorAll(".asm-dlg-two > :last-child .ui-status-line") || [])].map(s => s.textContent.trim()).find(s => /product/i.test(s)) || "";
      // Step all remaining variant counts down to 0 -> primary Release button must be disabled with "Choose at least one product to build."
      for (const dec of dlg?.querySelectorAll("button[aria-label^='Decrease ']") || []) dec.click();
      await new Promise(r => setTimeout(r, 100));
      const priAfterZero = dlg?.querySelector("[data-variant=primary]");
      const zeroDisabled = !!priAfterZero?.disabled;
      const zeroStatus = dlg?.querySelector(".ui-empty")?.textContent || "";
      // Step one back up, toggle freeze checkbox -> primary label must update
      dlg?.querySelector("button[aria-label^='Increase ']")?.click();
      await new Promise(r => setTimeout(r, 120));
      const freezeCb = [...(dlg?.querySelectorAll("input[type=checkbox]") || [])].find(c => c.closest("label")?.textContent?.includes("Release revision"));
      const labelBefore = dlg?.querySelector("[data-variant=primary]")?.textContent?.trim();
      if (freezeCb) { freezeCb.click(); await new Promise(r => setTimeout(r, 60)); }
      const labelAfter = dlg?.querySelector("[data-variant=primary]")?.textContent?.trim();
      const cancel = [...(dlg?.querySelectorAll("button") || [])].find(b => b.textContent.trim() === "Cancel");
      cancel?.click();
      return {opened: !!dlg, hasWhole: text.includes("Whole product"), hasBuild: text.includes("Build"), orphanOpts, firstWarnIdx, lastDangerIdx, hasPassBtn, hasProjectIcon, buildSummaryInitial, buildSummaryAfterStep, zeroDisabled, zeroStatus, hadFreeze: !!freezeCb, labelBefore, labelAfter};
    });
    await relPromise;
    assert.equal(releaseCheck.opened, true, "Release dialog opened on nested product");
    assert.equal(releaseCheck.hasWhole, true, "Release dialog shows Whole product tree");
    assert.equal(releaseCheck.hasBuild, true, "Release dialog shows Build steppers");
    assert.equal(releaseCheck.buildSummaryInitial, "3 products, 5 board orders", "P2-3: Release Build summary matches Quantities (5 board orders, not 10 installed boards)");
    assert.equal(releaseCheck.buildSummaryAfterStep, "2 products, 4 board orders", "P2-3: Stepping US to 0 dynamically updates board orders from 5 to 4");
    assert.equal(releaseCheck.orphanOpts, 0, "Release dialog has zero bare role=option outside listbox");
    assert.ok(releaseCheck.lastDangerIdx < 0 || releaseCheck.firstWarnIdx < 0 || releaseCheck.lastDangerIdx < releaseCheck.firstWarnIdx, "Blocker 4: blocking checks sort BEFORE warnings (" + JSON.stringify(releaseCheck) + ")");
    assert.equal(releaseCheck.hasPassBtn, true, "Blocker 4: overridable failures use progressive disclosure Pass with a reason…");
    assert.equal(releaseCheck.hasProjectIcon, true, "Blocker 4: Whole product tree uses project icon for sub-products");
    assert.equal(releaseCheck.zeroDisabled, true, "Release button disabled for 0-product build");
    assert.match(releaseCheck.zeroStatus, /at least one product/i, "0-product status prompts user");
    if (releaseCheck.hadFreeze) assert.notEqual(releaseCheck.labelBefore, releaseCheck.labelAfter, "Freeze checkbox updates primary Release label");
    // A working board that is bought or not supplied does not block the release, and its row says why.
    await page.evaluate(async () => {
      const tab = WaffleAssemblyUI.current(), rows = [...tab.state.model.sources.values()].filter(s => s.pcb).slice(0, 2);
      await tab.edit(rows.map((s, i) => ({op: "set", id: s.id, values: {revision: "working", supply: ["bought", "none"][i]}})));
      void tab.command("assembly-release");
    });
    const whole = page.locator("dialog[open] [role=list][aria-label='Whole product'] .ui-row");
    await whole.first().waitFor();
    const supplied = await whole.evaluateAll(all => all.map(r => [r.querySelector(".ui-row-meta").textContent.trim(), r.querySelector(".ui-dot").getAttribute("aria-label")]));
    for (const word of ["Bought", "Not supplied"]) assert.ok(supplied.some(([text, dot]) => text === word && dot === word), word + ": " + JSON.stringify(supplied));
    assert.ok(supplied.every(([, dot]) => dot), "every state has a name");
    await page.keyboard.press("Escape"); await page.waitForFunction(() => !document.querySelector("dialog[open]"));
    await page.evaluate(() => WaffleNavHost.act("undo"));
    // ------------------------------------------------------------------ 3b. Each command, dialog and field acts on the row it stands at, and says what it did not do
    {
      const now = fn => page.evaluate(`(${fn})(WaffleAssembly.read(WaffleNavHost.project()), WaffleAssemblyUI.current())`), closed = () => page.waitForFunction(() => !document.querySelector("dialog[open]")).catch(async () => { throw Error("The dialog stayed: " + await page.locator("dialog[open] footer").innerText()); });
      const dlg = page.locator("dialog[open]"), detail = page.locator(".asm-page:not([hidden]) .asm-detail"), side = name => page.locator(".asm .asm-side .ui-row", {hasText: name}).first();
      const cablesNow = () => now(m => Object.fromEntries([...m.runs.values()].map(r => [r.name, {run: r.id, cable: r.cable, kind: m.cables.get(r.cable).kind, along: m.cables.get(r.cable).ends.map(e => e.along)}])));
      await page.evaluate(() => {
        window.__told = [];
        const tab = WaffleAssemblyUI.current(), info = tab.host.info;
        tab.host.info = text => { window.__told.push(text); return info.call(tab.host, text); };
      });
      await setTheme(page, "light");
      await page.locator(".asm .ui-tab", {hasText: "Overview"}).click();
      await side("W1").click();
      // How boards are joined belongs to the base design.
      const variantId = await now((_, tab) => tab.state.variant.id), active = id => page.evaluate(id => WaffleAssemblyUI.current().switchVariant(id), id).then(() => page.waitForFunction(id => (WaffleAssemblyUI.current().state.variant?.id ?? null) === id, id));
      await active(null);
      const before = await cablesNow(), sharing = Object.values(before).filter(r => r.cable === before.W1.cable).length;
      assert.ok(sharing > 1, "W1 shares its cable");
      const change = dlg.locator("[aria-label='Change']"), kindOf = name => dlg.locator("[data-key='conn-kind'] button", {hasText: name}), save = async () => { await dlg.locator("[data-variant=primary]").click(); await closed(); };
      const undo = () => page.evaluate(() => WaffleNavHost.act("undo"));
      const focusedText = () => page.evaluate(() => document.activeElement?.textContent.trim());

      // Escape gives the keyboard back to the button that opened the dialog, also when the tab was drawn again meanwhile. A second press opens no second dialog.
      const barButton = text => page.locator(".asm .asm-bar button", {hasText: text}), focusOn = text => page.waitForFunction(text => document.activeElement?.textContent.trim() === text, text).catch(async () => assert.equal(await focusedText(), text));
      const rename = name => page.evaluate(({id, name}) => WaffleAssemblyUI.current().edit([{op: "set", id, values: {name}}]), {id: before.W5.run, name});
      for (const [button, text] of [[barButton("Connect boards…"), "Connect boards…"], [detail.locator("button", {hasText: "Edit…"}), "Edit…"], [barButton("Release assembly…"), "Release assembly…"]]) {
        await button.focus(); await page.keyboard.press("Enter"); await page.keyboard.press("Enter"); await dlg.first().waitFor();
        assert.equal(await dlg.count(), 1);
        await rename("W5 again"); await page.waitForFunction(() => /W5 again/.test(document.querySelector(".asm .asm-side").textContent));
        await page.keyboard.press("Escape"); await closed(); await focusOn(text);
        await undo(); await page.waitForFunction(() => !/W5 again/.test(document.querySelector(".asm .asm-side").textContent));
      }
      await barButton("Refresh").focus(); await page.keyboard.press("Enter"); await focusOn("Refresh");
      await page.waitForFunction(() => !WaffleAssemblyUI.current().state.reading); await focusOn("Refresh");
      // What another window changed meanwhile is not written over.
      await side("W1").click(); await detail.locator("button", {hasText: "Edit…"}).click();
      await dlg.locator("input[aria-label='Length']").fill("77");
      await page.evaluate(id => WaffleAssemblyUI.current().edit([{op: "set_cable", id, values: {supply: "ready"}}]), before.W1.cable);
      await dlg.locator("[data-variant=primary]").click();
      await page.waitForFunction(() => /W1 changed while this window was open/.test(document.querySelector("dialog[open]")?.textContent));
      await page.keyboard.press("Escape"); await closed();
      assert.deepEqual(await cablesNow(), before); await undo();
      // Nor is what a window decides by without changing it: the active variant, who else uses the cable, the revision of the board.
      const sensors = await now(m => { const [i] = [...m.instances.values()].filter(i => i.name === "Reference"); return {inst: i.id, source: i.source}; }), stored = () => page.evaluate(() => JSON.stringify(Object.entries(WaffleNavHost.project()).filter(([k]) => /^(assembly|interface)\./.test(k))));
      const edits = list => page.evaluate(list => WaffleAssemblyUI.current().apply(list), list), editW1 = async () => { await side("W1").click(); await detail.locator("button", {hasText: "Edit…"}).click(); await dlg.locator("[aria-label='Supply'] button", {hasText: /drawing/i}).click(); }, revised = () => edits([{op: "set", id: sensors.source, values: {revision: "working"}}]);
      const command = id => () => page.evaluate(([id, source]) => void WaffleAssemblyUI.current().command(id, source), [id, sensors.source]);
      for (const [what, variant, open, meanwhile, button] of [
        ["the active variant", variantId, editW1, () => active(null)],
        ["who uses the cable", null, editW1, () => edits([{op: "connect_cable", id: before.W2.run, cable: nested.ids.long}])],
        ["a connector", null, () => page.evaluate(async id => { const D = await WaffleLazy.need("WaffleAssemblyDialogs"), tab = WaffleAssemblyUI.current(); void D.jointStatement(tab, id, tab.state.boards.find(b => b.instance === id).interfaces[0].id); }, sensors.inst), revised],
        ["the contacts of a board", null, command("assembly-contacts"), revised],
        ["an update", null, command("assembly-review-update"), revised, "Accept"]
      ]) {
        await active(variant); assert.ok(await page.evaluate(() => WaffleAssemblyUI.current().refresh().then(Boolean)), "the boards are read again");
        await open(); await dlg.waitFor();
        const act = button ? dlg.locator("button", {hasText: button}).last() : dlg.locator("[data-variant=primary]");
        await act.waitFor();
        await meanwhile();
        const kept = await stored();
        await act.click();
        await page.waitForFunction(() => /changed while this window was open/.test(document.querySelector("dialog[open]")?.textContent)).catch(() => assert.fail(what + " changed and the window saved"));
        assert.equal(await stored(), kept, what);
        await page.keyboard.press("Escape"); await closed(); await undo();
      }
      await active(null); await side("W1").click();
      assert.deepEqual(await cablesNow(), before);
      // The joint window shows and writes the connector of the revision that the active variant has. US has the Reference at Rev A, with another connector.
      const joint = async (variant, distance) => {
        await active(variant); await page.evaluate(() => WaffleAssemblyUI.current().refresh());
        await page.evaluate(id => { const tab = WaffleAssemblyUI.current(); void WaffleAssemblyDialogs.jointStatement(tab, id, tab.state.boards.find(b => b.instance === id).interfaces[0].id); }, sensors.inst);
        const field = dlg.locator("input[aria-label='Mating distance']"); await field.waitFor();
        const shown = await field.inputValue();
        assert.match(await dlg.locator(".ui-section-note").textContent(), /every variant whose revision has the same connector/); await shot(page, "joint-statement");
        if (distance) { await field.fill(distance); await save(); } else { await page.keyboard.press("Escape"); await closed(); }
        return shown;
      };
      await joint(null, "4.5");
      assert.notEqual(await joint(nested.ids.us, "7"), "4.5", "what is said of Rev B is not shown for Rev A");
      assert.deepEqual([await joint(null), await joint(nested.ids.us)], ["4.5", "7"], "each revision keeps what is said of it");
      await undo(); await undo();
      // A board of the base design that uses the revision which US has of another board changes with it, and the window says so before Accept.
      const second = await page.evaluate(async ({like, us}) => {
        const tab = WaffleAssemblyUI.current(), {instances, sources} = tab.state.model, {source, choices, variant} = instances.get(like), {project, pcb, revision} = sources.get(choices[us].source);
        await tab.apply([{op: "add_board", name: "Reference 2", project, pcb, revision, variant}]);
        const {id} = [...tab.state.model.instances.values()].find(i => i.name === "Reference 2");
        await tab.apply([{op: "choose", id, variant: us, values: {source}}]);
        return choices[us].source;
      }, {like: sensors.inst, us: nested.ids.us});
      await active(nested.ids.us); await page.evaluate(() => WaffleAssemblyUI.current().refresh());
      await page.evaluate(id => void WaffleAssemblyUI.current().command("assembly-review-update", id), second);
      await dlg.locator("text=Also changed: Reference 2 in the base design.").waitFor(); await shot(page, "review-update-other-uses");
      await page.keyboard.press("Escape"); await closed(); await undo(); await undo();
      await page.evaluate(module => { const tab = WaffleAssemblyUI.current(); void tab.command("assembly-review-update", [...tab.state.model.sources.values()].find(s => s.project.id === module).id); }, nested.module.id);
      await dlg.locator("button", {hasText: "Accept for selected boards…"}).click();
      await page.locator("dialog[open] .ui-section-note", {hasText: "Variants without a revision of their own"}).waitFor(); await shot(page, "review-update-accept-for");
      while (await page.locator("dialog[open]").count()) { await page.keyboard.press("Escape"); await page.waitForTimeout(200); }
      // Another position does not touch what an update compares, so it is accepted.
      await active(null); await page.evaluate(() => WaffleAssemblyUI.current().refresh());
      await command("assembly-review-update")(); await dlg.locator("button", {hasText: "Accept"}).last().waitFor();
      await edits([{op: "place", instance: sensors.inst, pose: {datum: null, on: null, at: [200, 0, 0], turn: [0, 0, 0]}}]);
      await dlg.locator("button", {hasText: "Accept"}).last().click(); await closed();
      assert.equal(await now(m => { const i = [...m.instances.values()].find(i => i.name === "Reference"); return [i.pose.at[0], m.sources.get(i.source).revision].join(); }), "200,working");
      await undo(); await undo();
      await page.evaluate(() => WaffleAssemblyUI.current().refresh()); await side("W1").click();
      // Another kind is another cable: nothing asks for whom, the others keep theirs, and the new one has a name of its own.
      await detail.locator("button", {hasText: "Edit…"}).click();
      assert.equal(await change.count(), 1, "a shared cable asks for whom the change is");
      await change.locator("button", {hasText: "Everywhere"}).click();
      await kindOf("Table").click();
      assert.equal(await change.count(), 0);
      await save();
      const other = await cablesNow(), names = await now(m => [...m.cables.values()].map(c => c.name));
      assert.deepEqual([other.W1.kind, {...other, W1: null}], ["table", {...before, W1: null}]);
      assert.equal(new Set(names).size, names.length, "each cable has its own name: " + names.join(", "));
      await undo();
      await page.waitForFunction(was => [...WaffleAssemblyUI.current().state.model.runs.values()].find(r => r.name === "W1").cable === was, before.W1.cable);

      // A number that does not fit is named, and nothing is saved.
      await detail.locator("button", {hasText: "Edit…"}).click();
      await dlg.locator("input[aria-label='Length']").fill("9000000000");
      await shot(page, "20-connect-shared-cable");
      await dlg.locator("[data-variant=primary]").click();
      await page.waitForFunction(() => /Length: enter a number from 0 to/.test(document.querySelector("dialog[open]")?.textContent || ""));
      assert.deepEqual(await cablesNow(), before, "a length that does not fit is not saved");
      // Only the connection that is edited gets the new cable.
      await dlg.locator("input[aria-label='Length']").fill("120");
      await dlg.locator("[data-variant=primary]").click();
      await closed();
      const longer = await cablesNow(), [a, b] = longer.W1.along;
      assert.equal(b - a, 120);
      assert.deepEqual({...longer, W1: null}, {...before, W1: null}, "the other connections keep the cable");
      // Joined in another way, it is the same row, and no unused cable stays behind.
      await detail.locator("button", {hasText: "Edit…"}).click();
      await dlg.locator("[data-key='conn-kind'] button", {hasText: "Table"}).click();
      await shot(page, "21-connect-to-table");
      await dlg.locator("[data-variant=primary]").click();
      await closed();
      const table = await cablesNow();
      assert.deepEqual([table.W1.run, table.W1.kind], [before.W1.run, "table"]);
      assert.equal(await now(m => [...m.cables.keys()].filter(id => ![...m.runs.values()].some(r => r.cable === id || Object.values(r.choices || {}).some(c => c.cable === id))).length), 0, "no cable is left that nothing uses");

      // What the active variant has is what every place shows, and its page is the page of the release.
      await active(variantId);
      await page.evaluate(async ({run, cable}) => {
        const tab = WaffleAssemblyUI.current();
        await tab.edit([{op: "set_cable", id: cable, values: {name: "Table lead"}}, {op: "choose", id: run, variant: tab.state.variant.id, values: {cable}}]);
      }, {run: before.W2.run, cable: table.W1.cable});
      await side("W2").click();
      await page.waitForFunction(() => [...document.querySelectorAll(".asm .asm-side .ui-row")].some(r => /W2/.test(r.textContent) && /Table lead/.test(r.textContent)));
      assert.match(await detail.first().innerText(), /Table lead/, "the detail shows the cable of the variant");
      // A variant can have the cable of another connection. The dialog says where it is used, and gives the variant one of its own.
      await detail.locator("button", {hasText: "Edit…"}).click();
      assert.match(await dlg.innerText(), /This changes the cable of Europe only\.[^]*Used by W2 in Europe, W1\./);
      assert.equal(await dlg.locator("[data-key='conn-kind'] button").count(), 0, "another kind is chosen in the base design");
      await change.locator("button", {hasText: "Everywhere"}).click();
      assert.match(await dlg.innerText(), /This changes the cable everywhere it is used\./);
      assert.doesNotMatch(await dlg.innerText(), /Europe only\./);
      await change.locator("button", {hasText: "Europe only"}).click();
      await dlg.locator("[aria-label='Supply']").locator("button", {hasText: /drawing/i}).click();
      await shot(page, "23-variant-cable");
      await save();
      const mine = await now((m, tab) => { const of = name => [...m.runs.values()].find(r => r.name === name), row = id => m.cables.get(id), own = row(of("W2").choices[tab.state.variant.id].cable), w1 = row(of("W1").cable); return [own.name, own.supply, w1.name, w1.supply, of("W2").cable]; });
      assert.deepEqual([mine[0], mine[1], mine[2], mine[4]], ["Table lead 2", "drawing", "Table lead", before.W2.cable]);
      assert.notEqual(mine[3], "drawing", "W1 keeps its cable as it was");
      await undo();
      await page.waitForFunction(() => WaffleAssembly.read(WaffleNavHost.project()).cables.size && ![...WaffleAssembly.read(WaffleNavHost.project()).cables.values()].some(c => c.name === "Table lead 2"));
      await page.evaluate(() => { window.__exportedFiles.length = 0; });
      await detail.locator("button", {hasText: "Cable page…"}).click();
      await page.waitForFunction(() => window.__exportedFiles.length > 0);
      const sheet = await page.evaluate(() => window.__exportedFiles[0]);
      assert.equal(sheet.name, "Table lead.html");
      assert.match(sheet.text, /Instrument/);
      assert.doesNotMatch(sheet.text, /undefined|NaN/);
      await page.evaluate(() => WaffleNavHost.act("undo"));

      // A STEP file says which boards it does not hold.
      const apart = await page.evaluate(async () => {
        const tab = WaffleAssemblyUI.current(), one = [...tab.state.model.instances.values()].find(i => i.pose && WaffleAssemblyRows.settled(i, tab.state.variant.id).installed !== false);
        void tab.refresh(); // an edit that comes while the boards are read ends that reading
        await tab.edit([{op: "place", instance: one.id, pose: null}]);
        window.__exportedFiles.length = 0; window.__told.length = 0;
        return one.name;
      });
      await page.waitForFunction(() => !WaffleAssemblyUI.current().state.reading);
      await page.locator(".asm .asm-bar button", {hasText: "Export"}).click();
      await page.locator(".ui-menu button, [role=menuitem]", {hasText: "Product 3D (.step)"}).click();
      await page.waitForFunction(() => window.__told.some(text => /\.step/.test(text)));
      assert.match((await page.evaluate(() => window.__told)).join("\n"), new RegExp("leaves out .*" + apart + ".* has no position"));
      await page.evaluate(() => WaffleNavHost.act("undo"));

      // The focus stays in the list when the row that had the button is gone, also when something else removes the row. Delete does as Remove, in one step.
      for (const remove of [() => detail.locator("button", {hasText: /^Remove$/}).click(), async () => { await side("W1").focus(); await page.keyboard.press("Delete"); }]) {
        await side("W1").click();
        await remove();
        await page.waitForFunction(() => ![...WaffleAssembly.read(WaffleNavHost.project()).runs.values()].some(r => r.name === "W1"));
        await page.waitForFunction(() => !!document.activeElement?.closest(".asm-side .ui-row"));
        assert.equal(await now((_, tab) => tab.state.chosen), null, "a row that is gone is not chosen");
        await undo();
        await page.waitForFunction(() => [...WaffleAssemblyUI.current().state.model.runs.values()].some(r => r.name === "W1"));
      }

      // A name that is refused is told, and the field shows what is stored.
      const board = await now(m => { const i = [...m.instances.values()][0]; return {id: i.id, name: i.name}; });
      await page.evaluate(({id}) => { WaffleAssemblyUI.current().choose({kind: "instance", id}); window.__told.length = 0; }, board);
      const name = detail.locator("input[aria-label='Name']").first();
      await name.fill("N".repeat(5000)); await name.press("Tab");
      await page.waitForFunction(() => window.__told.length > 0);
      assert.equal(await now(m => [...m.instances.values()][0].name), board.name);
      await page.waitForFunction(want => document.querySelector(".asm-page:not([hidden]) .asm-detail input[aria-label='Name']")?.value === want, board.name);

      // A released revision takes no edit, and the tab does not say that a newer Waffle made it.
      await page.evaluate(async () => {
        await WaffleLazy.need("WaffleRevisions");
        const next = Waffle.clone(WaffleNavHost.project());
        WaffleRevisions.freeze(next, {date: "2026-12-29", letter: "Z"});
        await WaffleNavHost.replaceProject(next, {force: true, dirty: false});
        await WaffleAssemblyUI.open(WaffleNavHost);
      });
      await page.waitForFunction(() => WaffleAssemblyUI.current()?.state.model.readOnly);
      await side("W1").click();
      assert.equal(await page.locator(".asm .asm-notice").innerText(), "");
      assert.equal(await page.locator(".asm .asm-detail").locator("button", {hasText: /^(Edit…|Remove)$/}).count(), 0, "nothing offers an edit");
      assert.deepEqual(await page.locator(".asm .asm-bar button", {hasText: /^(Add|Connect boards…)$/}).evaluateAll(all => all.map(b => b.disabled)), [true, true]);
      // A command from the palette tells why, before a dialog asks for anything. Delete does nothing.
      await side("W1").focus(); await page.keyboard.press("Delete");
      for (const id of ["assembly-add-board", "assembly-connect"]) {
        await page.evaluate(id => { window.__told.length = 0; WaffleNavHost.act(id); }, id);
        await page.waitForFunction(() => window.__told.length > 0);
        assert.deepEqual([await dlg.count(), (await page.evaluate(() => window.__told)).length], [0, 1], id);
        assert.match((await page.evaluate(() => window.__told))[0], /Rev Z|read-only|new revision/i);
      }
      const [strip, foot] = await Promise.all([".revision-banner", ".asm .asm-foot"].map(at => page.locator(at).boundingBox()));
      assert.ok(strip.y + strip.height <= foot.y, "the read-only strip leaves the status line free");
      await shot(page, "22-released-product");
    }
    console.log("PASS 3. Nested product real folderOpenChild, synced Variants, Variants view, Ribbon cable strip, Quantities, Nested 3D, Release dialog");

    // A board that is missing inside a module is located from the notice. A board that is not found is told, with nothing opened.
    {
      const {sensor} = nested, lost = nestedFolders.find(f => f.id === sensor.id);
      await page.evaluate(async ({product, folders, lost}) => {
        WaffleDocViews.close("assembly");
        window.__installFolderHost(folders);
        const host = window.WaffleHost, open = host.openRecent, find = host.linkRecentProjects;
        host.linkRecentProjects = async id => id === lost.id && !window.__chosen ? [] : find(id);
        host.folderOpenChild = (inner => async o => { if (o.projectId === lost.id) throw Object.assign(Error("There is nothing there."), {code: "not-found"}); return inner(o); })(host.folderOpenChild);
        host.openRecent = async o => o.path.startsWith(lost.dir) && !window.__chosen ? [] : open(o);
        host.chooseProjectFolder = async () => { if (!window.__choose) return null; window.__chosen = window.__choose === lost.dir; const [found] = await open({path: window.__choose}); return found.folderProject; };
        await WaffleNavHost.replaceProject(product, {force: true, dirty: false});
        await WaffleAssemblyUI.open(WaffleNavHost);
        window.__told = [];
        const tab = WaffleAssemblyUI.current(), info = tab.host.info;
        tab.host.info = text => { window.__told.push(text); return info.call(tab.host, text); };
      }, {product: nested.product, folders: nestedFolders, lost: {id: lost.id, dir: lost.dir}});
      await page.waitForFunction(() => WaffleAssemblyUI.current()?.state.missing.length);
      assert.ok(await page.evaluate(() => { const {missing, model} = WaffleAssemblyUI.current().state; return missing.length > 1 && !model.sources.has(missing[0].source); }), "the first missing board is inside a module");
      // A variant whose name cannot be read is not the base design.
      const field = page.locator(".asm-page:not([hidden]) .asm-detail .ui-prop-row", {hasText: /^Variant/});
      await page.evaluate(({us, path}) => { const tab = WaffleAssemblyUI.current(); tab.switchVariant(us); tab.choose({kind: "instance", id: path}); }, {us: nested.ids.us, path: nested.ids.modules[2] + "/" + nested.inside.sensor});
      await field.waitFor(); assert.equal(await field.innerText().then(text => text.replace(/\s+/g, " ")), "Variant Not known");
      const openBoard = choose => page.evaluate(async ({id, choose}) => { window.__choose = choose; window.__told.length = 0; const tab = WaffleAssemblyUI.current(); await tab.openChild([...tab.state.model.sources.values()].find(s => s.project.id === id)); return window.__told; }, {id: lost.id, choose});
      assert.deepEqual(await openBoard(null), []);
      assert.match((await openBoard(nestedFolders.find(f => f.id !== lost.id).dir)).join(), /^The folder you chose is not /);
      await page.evaluate(dir => { window.__choose = dir; }, lost.dir);
      await page.locator(".asm-notice button", {hasText: "Locate board…"}).click();
      await page.waitForFunction(() => window.__chosen && !WaffleAssemblyUI.current().state.reading && !WaffleAssemblyUI.current().state.missing.length);
      assert.equal(await field.innerText().then(text => text.replace(/\s+/g, " ")), "Variant Low cost");
      // A project's page names the variant that each installed one has, and no other while the variant is changed.
      const named = await page.evaluate(async ({us, demo, module}) => {
        const tab = WaffleAssemblyUI.current(), box = document.querySelector(".asm-page:not([hidden]) .asm-detail"), seen = new Set(), row = () => [...box.querySelectorAll(".ui-row")].find(r => /Module 3/.test(r.textContent))?.textContent;
        tab.switchVariant(demo); tab.choose({kind: "source", id: [...tab.state.model.sources.values()].find(s => s.project.id === module).id});
        while (!/Base design/.test(row())) await new Promise(r => setTimeout(r, 20));
        const left = [...box.querySelectorAll(".ui-row")].find(r => /Module 2/.test(r.textContent))?.textContent;
        const watch = new MutationObserver(() => seen.add(row())); watch.observe(box, {childList: true, subtree: true});
        tab.switchVariant(us);
        while (!/Lite/.test(row())) await new Promise(r => setTimeout(r, 20));
        watch.disconnect();
        return {left, seen: [...seen]};
      }, {us: nested.ids.us, demo: nested.ids.demo, module: nested.module.id});
      assert.ok(named.seen.length && !named.seen.some(text => /Base design/.test(text)), JSON.stringify(named));
      assert.match(named.left, /Not installed/, "Demo leaves Module 2 out, without a variant of its own");
    }

    // ------------------------------------------------------------------ 4. 200 boards / 500 connections smoothness + touch check
    const t0 = Date.now();
    await page.evaluate(async ({product, folders}) => {
      WaffleDocViews.close("assembly");
      window.__installFolderHost(folders);
      await WaffleNavHost.replaceProject(product, {force: true, dirty: false});
      await WaffleAssemblyUI.open(WaffleNavHost);
    }, {product: stress.product, folders: stressFolders});
    await page.waitForFunction(() => WaffleAssemblyUI.current()?.state?.boards?.length === 200);
    await page.locator(".asm .ui-tab", {hasText: "Connections"}).click();
    await page.waitForSelector(".asm .asm-scroll .asm-table tbody tr");
    const stressStats = await page.evaluate(() => ({
      sideConns: document.querySelectorAll(".asm .asm-side [aria-label=Connections] .ui-row").length,
      domRows: document.querySelectorAll(".asm .asm-scroll .asm-table tbody tr").length,
      totalMates: WaffleAssemblyUI.current().state.model.mates.size
    }));
    const elapsed = Date.now() - t0;
    assert.equal(stressStats.totalMates, 500, "500 connections loaded");
    assert.ok(stressStats.sideConns <= 24, "Sidebar caps connections list at <= 24 for speed");
    assert.ok(stressStats.domRows < 100, "WaffleWindowedTable virtualizes 1,500+ rows into < 100 DOM rows");
    console.log(`PASS 4. 200 boards / 500 connections smooth in ${elapsed} ms (sidebar: ${stressStats.sideConns}, windowed DOM rows: ${stressStats.domRows})`);

    // Touch density check & screenshots (on nested product so variants, cables & sidebar show cleanly on narrow touch screen)
    await page.setViewportSize({width: 820, height: 1100});
    await page.evaluate(async ({product, folders}) => {
      WaffleDocViews.close("assembly");
      document.documentElement.dataset.pointer = "touch";
      document.documentElement.dataset.density = "touch";
      window.__installFolderHost(folders);
      await WaffleNavHost.replaceProject(product, {force: true, dirty: false});
      await WaffleAssemblyUI.open(WaffleNavHost);
    }, {product: nested.product, folders: nestedFolders});
    await page.waitForFunction(() => WaffleAssemblyUI.current()?.state?.report?.tree?.length >= 10);
    // P3-2 Regression: grouped child-product findings do not duplicate 'At N places' in both title and detail
    const dupPlacesCount = await page.evaluate(() => {
      const rows = [...document.querySelectorAll(".asm .asm-detail .ui-row")];
      return rows.filter(r => {
        const title = r.querySelector(".ui-row-title")?.textContent || "";
        const detail = r.querySelector(".ui-row-detail")?.textContent || "";
        return /\bAt \d+ places\b/i.test(title) && /\bAt \d+ places\b/i.test(detail);
      }).length;
    });
    assert.equal(dupPlacesCount, 0, "P3-2: No problem row duplicates 'At N places' in both title and detail");
    await setTheme(page, "light");
    await shot(page, "16-touch-overview-light");
    await page.locator(".asm .ui-tab", {hasText: "Connections"}).click();
    await page.waitForSelector(".asm .asm-scroll .asm-table tbody tr");
    await setTheme(page, "dark");
    await shot(page, "17-touch-connections-dark");

    // With a finger every row is as tall as the UI library's touch row, and the buttons of the bars can be hit.
    const touch = await page.context().newCDPSession(page);
    await touch.send("Emulation.setTouchEmulationEnabled", {enabled: true});
    await page.waitForFunction(() => matchMedia("(any-pointer:coarse)").matches);
    const tooSmall = () => page.evaluate(() => [...document.querySelectorAll(".asm :is(.ui-row,.asm-table tbody tr[tabindex],.asm-page > .ui-toolbar .ui-icon-button)")].flatMap(n => {
      const box = n.getBoundingClientRect(), hit = parseFloat(getComputedStyle(n, "::after").height) || 0, tall = Math.max(box.height, n.matches(".ui-icon-button") ? hit : 0);
      return box.height && tall < 36 ? [n.textContent.slice(0, 30) + " " + tall] : [];
    }));
    await page.waitForTimeout(150);
    assert.deepEqual(await tooSmall(), [], "touch rows of Connections");
    await page.locator(".asm .ui-tab", {hasText: "Overview"}).click();
    await page.waitForTimeout(150);
    assert.deepEqual(await tooSmall(), [], "touch targets of the overview");
    await touch.send("Emulation.setTouchEmulationEnabled", {enabled: false});
    await touch.detach();
    // Every control of the 3D bar is in sight, at this width and in the narrow window below.
    const cut = () => page.evaluate(() => { const bar = document.querySelector(".asm-page[data-view='3d'] > .ui-toolbar"), box = bar.getBoundingClientRect(); return [...bar.querySelectorAll("button,input,select")].filter(n => { const at = n.getBoundingClientRect(); return !at.width || at.left < box.left - 1 || at.right > box.right + 1; }).map(n => n.getAttribute("aria-label") || n.textContent); });
    await page.locator(".asm .ui-tab", {hasText: "3D"}).click();
    await page.waitForSelector(".asm-3d canvas");
    assert.deepEqual(await cut(), [], "the 3D bar at 820 px");
    await shot(page, "24-touch-3d");

    // P1.10: Narrow window (680x560) — .asm-detail must NEVER overlap .asm-side or .asm-foot
    await page.setViewportSize({width: 680, height: 560});
    await page.evaluate(() => {
      delete document.documentElement.dataset.pointer;
      delete document.documentElement.dataset.density;
    });
    await page.locator(".asm .ui-tab", {hasText: "Overview"}).click();
    await page.waitForTimeout(150);
    await setTheme(page, "light");
    await shot(page, "18-narrow-overview-light");
    const narrowRects = await page.evaluate(() => {
      const stage = document.querySelector(".asm-page[data-view=overview] .asm-stage")?.getBoundingClientRect();
      const det = document.querySelector(".asm-page[data-view=overview] .asm-detail")?.getBoundingClientRect();
      const side = document.querySelector(".asm .asm-side")?.getBoundingClientRect();
      const foot = document.querySelector(".asm .asm-foot")?.getBoundingClientRect();
      const noticeH = document.querySelector(".asm .asm-notice")?.getBoundingClientRect()?.height || 0;
      return {
        stageH: stage?.height || 0, detBottom: det?.bottom || 0, sideTop: side?.top || 0, footTop: foot?.top || 0, noticeH
      };
    });
    assert.ok(narrowRects.stageH >= 150, `Blocker 1: Narrow Overview stage height (${narrowRects.stageH}) stays usable (>= 150 px)`);
    assert.equal(narrowRects.noticeH, 0, "Blocker 1 / M2: No persistent diagnostic banner stealing vertical height");
    assert.ok(narrowRects.detBottom <= narrowRects.sideTop + 2, `Narrow .asm-detail bottom (${narrowRects.detBottom}) does not overlap .asm-side top (${narrowRects.sideTop})`);
    assert.ok(narrowRects.detBottom <= narrowRects.footTop + 2, `Narrow .asm-detail bottom (${narrowRects.detBottom}) does not overlap .asm-foot top (${narrowRects.footTop})`);
    // Every variant has its column. What does not fit is scrolled to.
    await page.locator(".asm .ui-tab", {hasText: "Variants"}).click();
    await page.waitForSelector("[data-view=variants] .asm-table");
    assert.deepEqual(await page.evaluate(() => { const box = document.querySelector("[data-view=variants] .asm-scroll"); return [[...box.querySelectorAll("th")].filter(h => h.getBoundingClientRect().width < 60).map(h => h.textContent), box.scrollWidth > box.clientWidth]; }), [[], true]);
    await page.locator(".asm .ui-tab", {hasText: "3D"}).click();
    await page.waitForSelector(".asm-3d canvas");
    await page.waitForTimeout(150);
    const narrow3DRects = await page.evaluate(() => ({
      canvasH: document.querySelector(".asm-3d canvas")?.getBoundingClientRect()?.height || 0,
      hoistedBar: document.querySelectorAll(".asm-page[data-view='3d'] > .ui-toolbar").length
    }));
    assert.ok(narrow3DRects.canvasH >= 150, `Blocker 1: Narrow 3D viewport height (${narrow3DRects.canvasH}) stays usable (>= 150 px)`);
    assert.deepEqual(await cut(), [], "the 3D bar in the narrow window");
    assert.equal(narrow3DRects.hoistedBar, 1, "Blocker 1: 3D toolbar is hoisted above .asm-over");
    await setTheme(page, "dark");
    await shot(page, "19-narrow-3d-dark");

    assert.deepEqual(errors, [], "Zero uncaught page errors across entire test run");
    console.log("PASS 5. Narrow (680x560) & touch (820x1100) layouts render cleanly with zero overlap and 0 page errors");
  } finally {
    await browser.close();
  }
});
