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
const {appFile} = require("../support/app-source-paths.cjs");
const D = require("../support/assembly-demo.cjs");
const N = require("../support/nested-demo.cjs");
N.modules(true);
for (const name of ["zipjs-deflate", "format-2-models"]) require(appFile(name + ".js"));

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

// Serialize real Format-2 folder bytes for each child project (manifest + docs + revision packs + models/assets).
function serializeFolders(owners) {
  const F = globalThis.WaffleFormat2, M = globalThis.WaffleFormat2Model, FM = globalThis.WaffleFormat2Models;
  return owners.map(owner => {
    const conv = M.fromEditor(owner, {encodeModel: FM.encode});
    const files = [];
    for (const {path: p, file} of conv.files) files.push([p, Buffer.from(F.serialize(file)).toString("base64")]);
    for (const {path: p, bytes} of [...conv.models, ...conv.assets]) files.push([p, Buffer.from(bytes).toString("base64")]);
    return {id: owner.id, name: owner.name, dir: owner.name, manifest: conv.manifestPath, files};
  });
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
  const stress = buildStressProduct();
  const demoFolders = serializeFolders(demo.owners);
  const nestedFolders = serializeFolders(nested.owners);
  const stressFolders = serializeFolders(stress.owners);

  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  const context = await browser.newContext({viewport: {width: 1380, height: 860}});
  const page = await context.newPage();
  page.setDefaultTimeout(25000);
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
      window.__installFolderHost = rawFolders => {
        const decodeB64 = b64 => {
          const bin = atob(b64), out = new Uint8Array(bin.length);
          for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
          return out;
        };
        const byPath = new Map(), byId = new Map();
        for (const f of rawFolders) {
          const fileMap = new Map(f.files.map(([p, b64]) => [p, decodeB64(b64)]));
          const entry = {id: f.id, name: f.name, dir: f.dir, manifest: f.manifest, files: fileMap};
          byPath.set(f.dir + "/" + f.manifest, entry);
          byPath.set(f.dir, entry);
          byId.set(f.id, entry);
        }
        const grants = new Map();
        let grantSeq = 0, leaseSeq = 0;
        const stats = {childOpens: 0, openGrants: 0, peakOpenGrants: 0, closes: 0};
        window.__folderStats = stats;
        window.WaffleHost = {
          folderGitGrant: "product-root",
          async folderOpenChild({grant, path: relPath, projectId}) {
            if (grant !== "product-root") throw Object.assign(Error("Invalid parent grant."), {code: "no-access"});
            if (!relPath || relPath.startsWith("/") || relPath.split("/").includes("..")) throw Object.assign(Error("Path escapes parent."), {code: "no-access"});
            const hit = byPath.get(relPath);
            if (!hit) throw Object.assign(Error("Child not found: " + relPath), {code: "not-found"});
            if (projectId && hit.id !== projectId) throw Object.assign(Error("Wrong project."), {code: "wrong-project"});
            const g = "child-" + (++grantSeq);
            grants.set(g, hit);
            stats.childOpens++;
            stats.openGrants++;
            if (stats.openGrants > stats.peakOpenGrants) stats.peakOpenGrants = stats.openGrants;
            return {grant: g, manifest: hit.manifest, name: hit.name, draftScope: "scope-" + hit.id};
          },
          async folderReadLease({grant}) {
            const hit = grants.get(grant);
            if (!hit) throw Object.assign(Error("Unknown grant."), {code: "no-access"});
            return {lease: "lease-" + (++leaseSeq), manifestHash: WaffleFormat2.sha256(hit.files.get(hit.manifest))};
          },
          async folderRead({grant, paths}) {
            const hit = grants.get(grant);
            if (!hit) throw Object.assign(Error("Unknown grant."), {code: "no-access"});
            const files = [];
            for (const p of paths) {
              const bytes = hit.files.get(p);
              if (!bytes) throw Object.assign(Error("Missing " + p), {code: "not-found"});
              files.push({path: p, bytes, sha256: WaffleFormat2.sha256(bytes), length: bytes.length});
            }
            return {files};
          },
          async folderRelease() { return true; },
          async folderClose({grant}) {
            if (grants.delete(grant)) { stats.openGrants--; stats.closes++; }
            return true;
          },
          async linkRecentProjects(projectId) {
            const hit = byId.get(projectId);
            return hit ? [{path: hit.dir + "/" + hit.manifest, projectId: hit.id, name: hit.name}] : [];
          },
          async openRecent(row) {
            const hit = byPath.get(row?.path);
            if (!hit) return [];
            const g = "recent-" + (++grantSeq);
            grants.set(g, hit);
            stats.openGrants++;
            if (stats.openGrants > stats.peakOpenGrants) stats.peakOpenGrants = stats.openGrants;
            return [{name: hit.manifest, folderProject: {grant: g, manifest: hit.manifest, name: hit.name}}];
          }
        };
      };
    });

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
        && document.querySelectorAll(".asm-3d > .ui-toolbar").length === 1
        && aside && aside.style.display !== "none" && (aside.textContent || "").includes("No position")
        && canvas && canvas.width > 0;
    });
    const d3Check649 = await page.evaluate(() => ({
      toolbars: document.querySelectorAll(".asm-page[data-view='3d'] .ui-toolbar").length,
      canvas: !!document.querySelector(".asm-3d canvas"),
      noPosList: (document.querySelector(".asm-3d aside")?.textContent || "").includes("No position"),
      hasFitSection: (document.querySelector(".asm-page[data-view='3d'] .asm-detail")?.textContent || "").includes("Fit"),
      hasPosSection: (document.querySelector(".asm-page[data-view='3d'] .asm-detail")?.textContent || "").includes("Position")
    }));
    assert.equal(d3Check649.toolbars, 1, "Single unified 3D toolbar (no duplicate Clearance toolbar)");
    assert.equal(d3Check649.canvas, true, "3D canvas rendered");
    assert.equal(d3Check649.noPosList, true, "Unplaced cards listed under No position");
    assert.equal(d3Check649.hasFitSection, true, "WaffleAssembly3D.sections Fit section mounted");
    assert.equal(d3Check649.hasPosSection, true, "WaffleAssembly3D.sections Position section mounted");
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

    // Test Review Update dialog on Card (Rev A -> Rev B with P3 role change)
    await page.locator(".asm .ui-tab", {hasText: "Overview"}).click();
    const reviewCheck = await page.evaluate(async () => {
      const tab = WaffleAssemblyUI.current();
      const cardSrc = [...tab.state.model.sources.values()].find(s => s.name === "Card");
      tab.choose({kind: "source", id: cardSrc.id});
      const p = tab.command("assembly-review-update");
      await new Promise(r => setTimeout(r, 350));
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
    console.log("PASS 2. Draft 649 real folderOpenChild, Overview, Face, Connections, Quantities (5x), 3D + Fit/Position, Export STEP, Review Update, Undo, real Release (with Format-2 designFiles), and post-tab-close live check");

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

    // Switch to Variants matrix view
    await page.locator(".asm .ui-tab", {hasText: "Variants"}).click();
    await page.waitForSelector(".asm [data-view=variants] .asm-table tbody tr");
    const varRows = await page.locator(".asm [data-view=variants] .asm-table tbody tr").count();
    assert.ok(varRows >= 10, "Variants matrix renders all assembly items");
    await setTheme(page, "light");
    await shot(page, "08-nested-variants-light");
    await setTheme(page, "dark");
    await shot(page, "09-nested-variants-dark");

    // Switch to Quantities view -> check per-variant columns
    await page.locator(".asm .ui-tab", {hasText: "Quantities"}).click();
    await page.waitForFunction(() => WaffleAssemblyUI.current()?.state?.quantities?.cables?.length >= 1);
    await setTheme(page, "light");
    await shot(page, "10-nested-quantities-light");

    // Select a ribbon cable (W1) -> verify laid-flat strip SVG renders
    await page.locator(".asm .ui-tab", {hasText: "Overview"}).click();
    await page.locator(".asm .asm-side .ui-row", {hasText: "W1"}).click();
    await page.waitForSelector(".asm .asm-detail .asm-svg");
    await setTheme(page, "dark");
    await shot(page, "11-nested-cable-strip-dark");

    // Switch to 3D view on nested product (placed nested modules + routed ribbon cables + shared meshes)
    await page.evaluate(euId => WaffleAssemblyUI.current().switchVariant(euId), nested.ids.europe);
    await page.waitForFunction(() => WaffleAssemblyUI.current()?.state?.variant?.name === "Europe" && WaffleAssemblyUI.current()?.state?.report != null);
    await page.locator(".asm .ui-tab", {hasText: "3D"}).click();
    await page.waitForSelector(".asm-3d canvas");
    await page.waitForFunction(() => {
      const c = document.querySelector(".asm-3d canvas");
      return c && c.width > 0 && c.height > 0 && WaffleAssemblyUI.current()?.state?.fit != null;
    });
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

    // Open Release dialog on nested product -> inspect Checks, Builds, & Whole product tree
    await setTheme(page, "light");
    const relPromise = page.evaluate(() => WaffleAssemblyUI.current().command("assembly-release"));
    await page.waitForSelector("dialog[open]");
    await page.waitForTimeout(450);
    await shot(page, "14-nested-release-light");
    await setTheme(page, "dark");
    await shot(page, "15-nested-release-dark");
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
    console.log("PASS 3. Nested product real folderOpenChild, synced Variants, Variants view, Ribbon cable strip, Quantities, Nested 3D, Release dialog");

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
    await setTheme(page, "light");
    await shot(page, "16-touch-overview-light");
    await page.locator(".asm .ui-tab", {hasText: "Connections"}).click();
    await page.waitForSelector(".asm .asm-scroll .asm-table tbody tr");
    await setTheme(page, "dark");
    await shot(page, "17-touch-connections-dark");
    assert.deepEqual(errors, [], "Zero uncaught page errors across entire test run");
    console.log("PASS 5. Narrow/touch layout renders cleanly with 0 page errors");
  } finally {
    await browser.close();
  }
});
