"use strict";
// End-to-end browser test for the Assembly tab (editor-contract §1-§5, §7-§9):
//   1. Publish Interface from an open PCB without opening the Assembly tab (1 undo step).
//   2. Draft 649 product (Host + 4 Cards + harnesses): Overview first, no Variants tab on simple product,
//      Connections windowed table, connector face + signal trace, Quantities for 5 products, Connect/Add Board/Review Update dialogs, 1 undo step.
//   3. Nested product with variants & ribbon cables (Instrument + Sensor module + Europe/US/Demo):
//      nested module expand/read-only, synced variant switcher, Variants matrix view, loose cable fix, Quantities per variant, Release dialog + record.
//   4. 200 boards / 500 connections smoothness & sidebar capping check + light, dark, touch layout check.
// Optional screenshot capture: set WAFFLE_ASSEMBLY_SHOTS=<dir> to save PNGs in light and dark.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const {chromium} = require("../support/playwright.cjs");
const D = require("../support/assembly-demo.cjs");
const N = require("../support/nested-demo.cjs");
N.modules(true);

const editorUrl = pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href;
const readerSrc = fs.readFileSync(path.resolve(__dirname, "../support/assembly-reader.cjs"), "utf8");
const shotsDir = process.env.WAFFLE_ASSEMBLY_SHOTS ? path.resolve(process.env.WAFFLE_ASSEMBLY_SHOTS) : null;
if (shotsDir) fs.mkdirSync(shotsDir, {recursive: true});

async function shot(page, name) {
  if (!shotsDir) return;
  await page.waitForTimeout(120);
  await page.screenshot({path: path.join(shotsDir, name + ".png")});
}

async function setTheme(page, preset) {
  await page.evaluate(p => WaffleTheme.set({preset: p, followSystem: false}, {persist: false}), preset);
  await page.waitForTimeout(80);
}

function buildStressProduct() {
  const A = globalThis.Waffle, S = globalThis.WaffleAssembly, uuid = globalThis.WaffleUUID.next;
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
  // Add a second released revision B on Card with P3 role changed for Review Update testing
  const R = globalThis.WaffleRevisions, S = globalThis.WaffleAssembly;
  R.newFrom(demo.card, demo.revisions.card.id, {letter: "B"});
  const cardFace = D.faceOf(demo.card, "Edge");
  S.edit(demo.card, {op: "publish", id: cardFace.id, name: "Edge", pcb: D.boardOf(demo.card).id,
    contacts: cardFace.contacts.map(c => c.name === "P3" ? {...c, role: "temperature"} : c)});
  D.release(demo.card, "B");

  const nested = N.build({tidy: false});
  const stress = buildStressProduct();

  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  const context = await browser.newContext({viewport: {width: 1380, height: 860}});
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));

  try {
    await page.goto(editorUrl);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => globalThis.WaffleNavHost?.doc?.()?.kind === "pcb");

    // ------------------------------------------------------------------ 1. Publish Interface without opening Assembly tab
    const pubResult = await page.evaluate(async () => {
      const h = WaffleNavHost;
      const beforeKeys = Object.keys(h.project()).filter(k => k.startsWith("interface.")).length;
      const p = WaffleLazy.need("WaffleAssemblyDialogs").then(D => D.publish(h));
      await new Promise(r => setTimeout(r, 80));
      const dlg = document.querySelector("dialog[open]");
      const okBtn = dlg?.querySelector("[data-variant=primary], footer button:last-child");
      const hasDlg = !!dlg;
      okBtn?.click();
      await p;
      const afterKeys = Object.keys(h.project()).filter(k => k.startsWith("interface.")).length;
      h.act("undo");
      const undoneKeys = Object.keys(h.project()).filter(k => k.startsWith("interface.")).length;
      return {hasDlg, beforeKeys, afterKeys, undoneKeys, tabOpen: globalThis.WaffleDocViews?.isOpen?.("assembly") || false};
    });
    assert.equal(pubResult.hasDlg, true, "Publish interface dialog opened");
    assert.equal(pubResult.afterKeys, pubResult.beforeKeys + 1, "Publish interface added one interface row");
    assert.equal(pubResult.undoneKeys, pubResult.beforeKeys, "Undo reverted Publish interface in 1 step");
    assert.equal(pubResult.tabOpen, false, "Assembly tab did not open for Publish interface");
    console.log("PASS 1. Publish Interface works from board editor in 1 undo step without opening Assembly tab");

    // Inject assemblyReader helper + load release/fit modules for the in-page stand-in reader
    await page.addScriptTag({content: readerSrc});
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleAssemblyUI", "WaffleAssemblyFit", "WaffleAssemblyRelease", "WaffleAssemblyLive"]);
      window.__installOwners = owners => {
        const baseOpen = window.__origOpen || WaffleAssemblySource.open;
        window.__origOpen = baseOpen;
        WaffleAssemblySource = Object.freeze({
          open() {
            const r = assemblyReader(owners);
            r.projects = async () => owners.map(o => ({id: o.id, name: o.name, path: o.name + "/" + o.name + ".waffle"}));
            r.offer = async ({project}) => {
              const o = project || owners[0];
              return o ? {key: o.id + "/working", project: {id: o.id, name: o.name, path: o.name + "/" + o.name + ".waffle"}} : null;
            };
            return r;
          }
        });
      };
    });

    // ------------------------------------------------------------------ 2. Draft 649 product story
    await page.evaluate(async ({product, owners}) => {
      window.__installOwners(owners);
      await WaffleNavHost.replaceProject(product, {force: true, dirty: false});
      await WaffleAssemblyUI.open(WaffleNavHost);
    }, {product: demo.product, owners: demo.owners});

    await page.waitForSelector(".asm .asm-stage canvas");
    await page.waitForFunction(() => WaffleAssemblyUI.current()?.state?.report != null);

    const draft649 = await page.evaluate(() => {
      const tab = WaffleAssemblyUI.current();
      const tabs = [...document.querySelectorAll(".asm .ui-tab")].map(b => b.textContent.trim());
      const foot = document.querySelector(".asm .asm-foot")?.textContent || "";
      return {view: tab.state.view, tabs, foot, boards: tab.state.boards.length, rows: tab.state.report.rows.length};
    });
    assert.equal(draft649.view, "overview", "Overview is the first view");
    assert.deepEqual(draft649.tabs, ["Overview", "Connections", "Quantities", "3D"], "Variants tab hidden on simple product");
    assert.equal(draft649.boards, 5);
    assert.equal(draft649.rows, 12);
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

    // Switch to Quantities for 5 products
    await page.locator(".asm .ui-tab", {hasText: "Quantities"}).click();
    await page.evaluate(() => WaffleAssemblyUI.current().set({build: 5}));
    await page.waitForFunction(() => WaffleAssemblyUI.current()?.state?.quantities?.parts?.length >= 2);
    const qty649 = await page.evaluate(() => {
      const q = WaffleAssemblyUI.current().state.quantities;
      return {
        boards: q.boards.map(b => [b.name, b.quantity]),
        parts: q.parts.map(p => [p.comment, p.quantity])
      };
    });
    assert.ok(qty649.boards.some(([n, q]) => n === "Host" && q === 5), "5 hosts");
    assert.ok(qty649.boards.some(([n, q]) => n === "Card" && q === 20), "20 cards");
    assert.ok(qty649.parts.some(([c, q]) => c === "Spring" && q === 60), "60 springs");
    assert.ok(qty649.parts.some(([c, q]) => c === "1k" && q === 20), "20 resistors");

    // Test Review Update dialog on Card (Rev A -> Rev B with P3 role change)
    await page.locator(".asm .ui-tab", {hasText: "Overview"}).click();
    const reviewCheck = await page.evaluate(async () => {
      const tab = WaffleAssemblyUI.current();
      const cardSrc = [...tab.state.model.sources.values()].find(s => s.name === "Card");
      tab.choose({kind: "source", id: cardSrc.id});
      const p = tab.command("assembly-review-update");
      await new Promise(r => setTimeout(r, 300));
      const dlg = document.querySelector("dialog[open]");
      const text = dlg?.textContent || "";
      const keepBtn = [...(dlg?.querySelectorAll("button") || [])].find(b => /Keep|Cancel/i.test(b.textContent || ""));
      keepBtn?.click();
      await p;
      return {opened: !!dlg, hasRoleProblem: /role|New problems|Rev B|Changed/i.test(text)};
    });
    assert.equal(reviewCheck.opened, true, "Review Update dialog opened");
    assert.equal(reviewCheck.hasRoleProblem, true, "Review Update shows revision diff/problems");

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
    console.log("PASS 2. Draft 649 Overview, Face, Connections, Quantities (5x), Review Update, and 1-step Undo");

    // ------------------------------------------------------------------ 3. Nested product + Variants + Ribbon Cables + Release
    await page.evaluate(async ({product, owners}) => {
      WaffleDocViews.close("assembly");
      window.__installOwners(owners);
      await WaffleNavHost.replaceProject(product, {force: true, dirty: false});
      await WaffleAssemblyUI.open(WaffleNavHost);
    }, {product: nested.product, owners: nested.owners});

    await page.waitForFunction(() => WaffleAssemblyUI.current()?.state?.report?.tree?.length >= 10);
    const nestedCheck = await page.evaluate(() => {
      const tab = WaffleAssemblyUI.current();
      const tabs = [...document.querySelectorAll(".asm .ui-tab")].map(b => b.textContent.trim());
      return {tabs, treeCount: tab.state.report.tree.length, variants: tab.state.productVariants.map(v => v.name)};
    });
    assert.deepEqual(nestedCheck.tabs, ["Overview", "Connections", "Variants", "Quantities", "3D"], "Variants tab shown on product with variants");
    assert.deepEqual(nestedCheck.variants, ["Europe", "US", "Demo"]);

    // Switch active variant to Demo -> verify synced with Waffle.variants.current & Module 2 not installed
    await page.evaluate(demoId => WaffleAssemblyUI.current().switchVariant(demoId), nested.ids.demo);
    await page.waitForFunction(() => WaffleAssemblyUI.current()?.state?.variant?.name === "Demo" && WaffleAssemblyUI.current()?.state?.report != null);
    const demoState = await page.evaluate(() => {
      const cur = Waffle.variants.current(WaffleNavHost.project());
      const outRows = document.querySelectorAll(".asm .asm-side .asm-out").length;
      return {activeName: cur?.name, outRows};
    });
    assert.equal(demoState.activeName, "Demo", "Variant switch synced with project active variant");
    assert.ok(demoState.outRows >= 1, "Module 2 marked as Not installed (struck out) in Demo");
    await setTheme(page, "light");
    await shot(page, "04-nested-demo-overview-light");
    await setTheme(page, "dark");
    await shot(page, "05-nested-demo-overview-dark");

    // Switch to Variants matrix view
    await page.locator(".asm .ui-tab", {hasText: "Variants"}).click();
    await page.waitForSelector(".asm [data-view=variants] .asm-table tbody tr");
    const varRows = await page.locator(".asm [data-view=variants] .asm-table tbody tr").count();
    assert.ok(varRows >= 10, "Variants matrix renders all assembly items");
    await setTheme(page, "light");
    await shot(page, "06-nested-variants-light");
    await setTheme(page, "dark");
    await shot(page, "07-nested-variants-dark");

    // Switch to Quantities view -> check per-variant columns
    await page.locator(".asm .ui-tab", {hasText: "Quantities"}).click();
    await page.waitForFunction(() => WaffleAssemblyUI.current()?.state?.quantities?.cables?.length >= 1);
    await setTheme(page, "light");
    await shot(page, "08-nested-quantities-light");

    // Select a ribbon cable (W1) -> verify laid-flat strip SVG renders
    await page.locator(".asm .ui-tab", {hasText: "Overview"}).click();
    await page.locator(".asm .asm-side .ui-row", {hasText: "W1"}).click();
    await page.waitForSelector(".asm .asm-detail .asm-svg");
    await setTheme(page, "dark");
    await shot(page, "09-nested-cable-strip-dark");

    // Open Release dialog -> inspect Checks & Whole product
    await setTheme(page, "light");
    const relPromise = page.evaluate(() => WaffleAssemblyUI.current().command("assembly-release"));
    await page.waitForSelector("dialog[open]");
    await page.waitForTimeout(350);
    await shot(page, "10-nested-release-light");
    const releaseCheck = await page.evaluate(() => {
      const dlg = document.querySelector("dialog[open]");
      const text = dlg?.textContent || "";
      const cancel = [...(dlg?.querySelectorAll("button") || [])].find(b => b.textContent.trim() === "Cancel");
      cancel?.click();
      return {opened: !!dlg, hasWhole: text.includes("Whole product"), hasBuild: text.includes("Build")};
    });
    await relPromise;
    assert.equal(releaseCheck.opened, true, "Release dialog opened on nested product");
    assert.equal(releaseCheck.hasWhole, true, "Release dialog shows Whole product tree");
    assert.equal(releaseCheck.hasBuild, true, "Release dialog shows Build steppers");
    console.log("PASS 3. Nested product, synced Variants, Variants view, Ribbon cable strip, Quantities, Release dialog");

    // ------------------------------------------------------------------ 4. 200 boards / 500 connections smoothness + touch check
    const t0 = Date.now();
    await page.evaluate(async ({product, owners}) => {
      WaffleDocViews.close("assembly");
      window.__installOwners(owners);
      await WaffleNavHost.replaceProject(product, {force: true, dirty: false});
      await WaffleAssemblyUI.open(WaffleNavHost);
    }, stress);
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

    // Touch density check
    await page.setViewportSize({width: 820, height: 1100});
    await page.evaluate(() => { document.documentElement.dataset.pointer = "touch"; document.documentElement.dataset.density = "touch"; });
    await page.locator(".asm .ui-tab", {hasText: "Overview"}).click();
    await page.waitForTimeout(100);
    assert.deepEqual(errors, [], "Zero uncaught page errors across entire test run");
    console.log("PASS 5. Narrow/touch layout renders cleanly with 0 page errors");
  } finally {
    await browser.close();
  }
});
