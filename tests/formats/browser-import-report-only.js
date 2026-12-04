"use strict";
// Opening a source design shows its Import Report and nothing else. File › Open, Import, a drop, the Start Page,
// Open Recent and a file from the system all end in WaffleDesignReader.open, which adopts the project and shows
// the report (import-reports.js showImport). No document opens a tab, not even for one frame; the Projects panel
// lists every document and choosing one opens it. Closing the report opens the tab of the document under it, and
// Reopen Closed Document brings the documents back. A clean import still shows its report.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const APP = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;
const ALTIUM = path.join(__dirname, "../fixtures/altium/pidp11-io-expander");
const KICAD = path.join(__dirname, "../fixtures/import");

// The document strip as the user sees it: each tab's name, (hidden) when closed, * when selected.
const strip = page => page.evaluate(() => ({
  documents: [...document.querySelectorAll("#document-tabs > [data-tab]")].map(t => ({id: t.dataset.tab, hidden: t.hidden, selected: t.getAttribute("aria-selected") === "true"})),
  views: [...document.querySelectorAll("#document-tabs > [data-view]")].map(t => t.textContent.trim()),
  covered: document.body.classList.contains("document-view-active"),
  tree: [...document.querySelectorAll("#documents [data-doc]")].map(n => n.dataset.doc),
  project: WaffleNavHost.project().documents.map(d => d.id),
  current: WaffleNavHost.currentId()
}));
const visibleTabs = s => s.documents.filter(t => !t.hidden).map(t => t.id);

// Records every animation frame from now on in which a document tab of the next project was visible.
async function watchFrames(page) {
  await page.evaluate(() => {
    const seen = globalThis.__importFrames = {tabs: 0, frames: 0};
    const before = new Set(WaffleNavHost.project().documents.map(d => d.id));
    (function frame() {
      if (seen.stop) return;
      const report = document.querySelector("#document-tabs > [data-view]");
      if (!before.has(WaffleNavHost.project().documents[0]?.id)) {
        seen.frames++;
        if ([...document.querySelectorAll("#document-tabs > [data-tab]")].some(t => !t.hidden && t.getClientRects().length)) seen.tabs++;
        if (report) { seen.stop = true; return; }
      }
      requestAnimationFrame(frame);
    })();
  });
}

async function importedOnlyReport(page, name) {
  await page.waitForFunction(name => document.querySelector(".import-report") && WaffleNavHost.project().name === name, name);
  const s = await strip(page);
  assert.equal(s.views.length, 1, "one view opens: " + s.views.join(", "));
  assert.match(s.views[0], /^Import Report · /);
  assert.ok(s.covered, "the report covers the canvas");
  assert.deepEqual(visibleTabs(s), [], "no imported document opens a tab");
  assert.deepEqual(s.documents.map(t => t.id).sort(), s.project.slice().sort(), "every document keeps a closed tab");
  assert.deepEqual([...new Set(s.tree)].sort(), s.project.slice().sort(), "the Projects panel lists every document");
  const frames = await page.evaluate(() => globalThis.__importFrames);
  if (frames) assert.equal(frames.tabs, 0, "no document tab was painted while the project opened");
  return s;
}

// Each case in a new context: a fresh Start Page, with no recovery copy of the import before it.
async function fresh(browser, errors) {
  const context = await browser.newContext({viewport: {width: 1280, height: 800}}), page = await context.newPage();
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(30000);
  await page.goto(APP);
  return page;
}

async function startPageImport(page, files, name) {
  const open = page.locator("dialog.sp-dialog[open]").getByRole("button", {name: "Import from Altium or KiCad…", exact: true});
  await open.waitFor();
  await watchFrames(page);
  const chooser = page.waitForEvent("filechooser");
  await open.click();
  await (await chooser).setFiles(files);
  return importedOnlyReport(page, name);
}

module.exports = async function importReportOnly(browser) {
  const errors = [], contexts = [];
  const open = async () => { const page = await fresh(browser, errors); contexts.push(page.context()); return page; };
  try {
    // 1. The Start Page's Import (File › Import and Open take the same path).
    const altium = ["PCB-PiDP11IOExpander.PrjPcb", "PiDP11IOExpander.SchDoc", "PiDP11IOExpander.PcbDoc"].map(n => path.join(ALTIUM, n));
    let page = await open(), s = await startPageImport(page, altium, "PCB-PiDP11IOExpander");
    const under = s.current, board = await page.evaluate(() => WaffleNavHost.project().documents.find(d => d.kind === "pcb").id);
    assert.notEqual(board, under, "the report covers the schematic");
    // Choosing a document in the Projects panel opens it.
    await page.locator('#documents [data-doc="' + board + '"]').first().click();
    await page.waitForFunction(id => WaffleNavHost.currentId() === id, board);
    s = await strip(page);
    assert.deepEqual(visibleTabs(s), [board], "choosing the board opens its tab alone");
    assert.ok(!s.covered && s.documents.find(t => t.id === board).selected, "the board shows on the canvas");
    // Choosing the document the report covered opens it too.
    await page.locator('#documents [data-doc="' + under + '"]').first().click();
    await page.waitForFunction(id => WaffleNavHost.currentId() === id, under);
    s = await strip(page);
    assert.deepEqual(visibleTabs(s).sort(), [board, under].sort());
    assert.equal(s.views.length, 1, "the report keeps its tab");

    // 2. Closing the report opens the tab of the document under it: the canvas never shows a document without its tab.
    page = await open();
    s = await startPageImport(page, altium, "PCB-PiDP11IOExpander");
    await page.locator("#document-tabs > [data-view] .view-tab-close").click();
    await page.waitForFunction(() => !document.querySelector("#document-tabs > [data-view]"));
    s = await strip(page);
    assert.deepEqual(visibleTabs(s), [s.current], "closing the report opens the covered document's tab");
    assert.ok(s.documents.find(t => t.id === s.current).selected);

    // 3. Reopen Closed Document brings back a document each time and shows it.
    page = await open();
    s = await startPageImport(page, altium, "PCB-PiDP11IOExpander");
    const covered = s.current;
    await page.evaluate(() => WaffleNavHost.act("reopen-document"));
    await page.waitForFunction(id => WaffleNavHost.currentId() !== id, covered);
    s = await strip(page);
    assert.deepEqual(visibleTabs(s), [s.current], "the first reopen shows the other document");
    assert.ok(!s.covered);
    await page.evaluate(() => WaffleNavHost.act("reopen-document"));
    await page.waitForFunction(id => WaffleNavHost.currentId() === id, covered);
    assert.equal(visibleTabs(await strip(page)).length, 2, "the second reopen brings back the covered document");

    // 4. A file handed to the editor (a drop, Open Recent, a file from the system, the command line): a KiCad project
    // through WaffleNavHost.openFiles, the entry point those share.
    page = await open();
    await page.locator("dialog.sp-dialog[open]").waitFor();
    await watchFrames(page);
    const kicad = ["demo.kicad_pro", "demo.kicad_pcb", "root.kicad_sch", "child.kicad_sch"]
      .map(name => ({name, data: fs.readFileSync(path.join(KICAD, name)).toString("base64")}));
    await page.evaluate(list => {
      const files = list.map(f => new File([Uint8Array.from(atob(f.data), c => c.charCodeAt(0))], f.name));
      WaffleNavHost.openFiles(files);
    }, kicad);
    s = await importedOnlyReport(page, "demo");
    assert.ok(s.project.length >= 3, "the sheets and the board are in the project");
    assert.deepEqual(errors, []);
    console.log("PASS import shows only its report: no document tab opens or flashes, Projects opens documents, closing the report and Reopen Closed Document open their tabs");
  } finally {
    for (const context of contexts) await context.close();
  }
};

if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  (async () => {
    const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
    try { await module.exports(browser); } finally { await browser.close(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
