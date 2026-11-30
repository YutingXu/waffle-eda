"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const zlib = require("node:zlib");
const {appFile} = require("../support/app-source-paths.cjs");
const S = require("../support/docs-family-ui.cjs");

function parseZip(bytes) {
  assert.ok(bytes.length > 100);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  assert.equal(view.getUint32(0, true), 0x04034b50, "valid .pptx local header PK\\x03\\x04");
  let eocd = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 65557); i--) {
    if (view.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  }
  assert.ok(eocd >= 0, "EOCD present");
  const count = view.getUint16(eocd + 10, true);
  const centralSize = view.getUint32(eocd + 12, true);
  const centralOffset = view.getUint32(eocd + 16, true);
  assert.equal(centralOffset + centralSize, eocd);
  const out = new Map();
  let pos = centralOffset;
  for (let i = 0; i < count; i++) {
    assert.equal(view.getUint32(pos, true), 0x02014b50);
    const crc = view.getUint32(pos + 16, true);
    const uncomp = view.getUint32(pos + 24, true);
    const nameLen = view.getUint16(pos + 28, true);
    const extraLen = view.getUint16(pos + 30, true);
    const commentLen = view.getUint16(pos + 32, true);
    const localOffset = view.getUint32(pos + 42, true);
    const name = Buffer.from(bytes.subarray(pos + 46, pos + 46 + nameLen)).toString("utf8");
    const lNameLen = view.getUint16(localOffset + 26, true);
    const lExtraLen = view.getUint16(localOffset + 28, true);
    const start = localOffset + 30 + lNameLen + lExtraLen;
    const data = bytes.slice(start, start + uncomp);
    assert.equal(zlib.crc32(data), crc, "CRC-32 ok for " + name);
    out.set(name, data);
    pos += 46 + nameLen + extraLen + commentLen;
  }
  return out;
}

// Python's zipfile and XML parser, independent of the writer: the archive tests clean and every
// .xml and .rels part parses.
function pythonValidates(file) {
  const {spawnSync} = require("node:child_process");
  const script = [
    "import sys, zipfile, xml.dom.minidom as m",
    "z = zipfile.ZipFile(sys.argv[1])",
    "assert z.testzip() is None, 'corrupt member'",
    "parts = [n for n in z.namelist() if n.endswith(('.xml', '.rels'))]",
    "for n in parts: m.parseString(z.read(n))",
    "print(len(parts))"
  ].join("\n");
  const r = spawnSync("python3", ["-I", "-c", script, file], {encoding: "utf8"});
  assert.equal(r.status, 0, "Python rejected " + file + ": " + r.stderr);
  return Number(r.stdout.trim());
}

async function openEditor(browser, profileName, webkit = false) {
  const P = S.PROFILES[profileName];
  const context = await browser.newContext({
    viewport: P.viewport,
    hasTouch: P.touch,
    reducedMotion: "reduce",
    deviceScaleFactor: 1,
    acceptDownloads: true
  });
  await context.route(/^https?:/, route => route.abort());
  const page = await context.newPage();
  page.setDefaultTimeout(20000);
  page.errors = [];
  page.on("pageerror", e => page.errors.push(e.message));
  if (webkit) {
    await page.addInitScript(() => {
      addEventListener("mousedown", e => {
        const b = e.target.closest?.("button, summary, [role=button], [role=tab]");
        if (!b) return;
        e.preventDefault();
        const a = document.activeElement;
        if (a && a !== document.body && !b.contains(a)) a.blur();
      }, true);
    });
  }
  await page.goto(pathToFileURL(appFile("index.html")).href);
  await page.locator("dialog.sp-dialog[open]").getByRole("button", {name: "Continue to editor", exact: true}).click();
  await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, P.theme);
  await page.waitForFunction(() => globalThis.AtriumExtensions?.attached);
  return {context, page};
}

async function verifyProfile(browser, profileName) {
  const {context, page} = await openEditor(browser, profileName, profileName !== "dark");
  try {
    // 1. Cold inactive waffle.pptx + File › Export + Quick Search contributions.
    const cold = await page.evaluate(() => ({
      info: AtriumExtensions.list().find(e => e.id === "waffle.pptx"),
      workerRunning: AtriumExtensions.workers.some(w => w.members.includes("waffle.pptx")),
      menuItem: !!document.querySelector('#sub-file-export [data-extension="waffle.pptx"]')
    }));
    assert.equal(cold.info?.enabled, true);
    assert.equal(cold.info?.status, "inactive");
    assert.equal(cold.workerRunning, false, "waffle.pptx stays cold until invoked");
    assert.equal(cold.menuItem, true, "File > Export has Slides (PowerPoint)…");

    // Quick Search finds contributed command while worker stays cold.
    await page.evaluate(() => AtriumNavHost.act("search"));
    const palette = page.locator('dialog[open]:has([role="combobox"])').first();
    await palette.waitFor();
    const searchInput = palette.locator('[role="combobox"]').first();
    await searchInput.fill(">PowerPoint");
    await palette.getByText(/Export Slides as PowerPoint/).first().waitFor();
    await page.keyboard.press("Escape");
    await palette.waitFor({state: "hidden"});
    assert.equal(await page.evaluate(() => AtriumExtensions.workers.some(w => w.members.includes("waffle.pptx"))), false);

    // 2. Load multi-slide project, enable butter.slides, open Views › Slides.
    await S.slidesProject(page);
    await S.enable(page, ["savedViews", "slides"]);
    await S.run(page, "butter.slides.panel");
    const panel = page.locator(".panel-views"), pane = panel.locator("[data-pane=slides]");
    await pane.locator(".docs-strip .ui-thumb").first().waitFor();

    // Ensure mixed aspects (16:9 and 4:3) and multiline speaker notes with XML special chars.
    await page.evaluate(async () => {
      const list = AtriumNavHost.project().slides;
      await AtriumButterEditor.apply("butter.slides.update", {
        id: list[0].id,
        aspect: "16:9",
        notes: "Slide 1 notes & <details>\nSecond line"
      });
      if (list[1]) {
        await AtriumButterEditor.apply("butter.slides.update", {
          id: list[1].id,
          aspect: "4:3"
        });
      }
    });

    const exportBtn = pane.getByRole("button", {name: "Export…", exact: true});
    const press = loc => profileName === "touch" ? loc.tap() : loc.click();

    // Touch target check (>= 44px on touch profile).
    if (profileName === "touch") {
      const btnBox = await exportBtn.boundingBox();
      assert.ok(btnBox.height >= 44, `touch Export… button height ${btnBox.height} >= 44`);
    }

    // 3. Export… dropdown toggle (WebKit focus safe).
    await press(exportBtn);
    const menu = page.locator(".nav-menu.action-menu[role=menu]").last();
    await menu.waitFor();
    assert.equal(await exportBtn.getAttribute("aria-expanded"), "true");
    await menu.getByRole("menuitem", {name: "Export PowerPoint (.pptx)…", exact: true}).waitFor();
    await press(exportBtn);
    await menu.waitFor({state: "hidden"});
    assert.equal(await exportBtn.getAttribute("aria-expanded"), "false");

    // 4. Disabled extension state shows disabled item + Enable PowerPoint Export… -> opens Manager.
    await page.evaluate(() => AtriumExtensions.setEnabled("waffle.pptx", false));
    await press(exportBtn);
    await menu.waitFor();
    const disabledPptx = menu.getByRole("menuitem", {name: "Export PowerPoint (.pptx)…", exact: true});
    assert.equal(await disabledPptx.isDisabled(), true);
    const enableEntry = menu.getByRole("menuitem", {name: "Enable PowerPoint Export…", exact: true});
    await enableEntry.click();
    const manager = page.getByRole("dialog", {name: "Extensions", exact: true});
    await manager.waitFor();
    await manager.getByRole("button", {name: "Close", exact: true}).click();
    await manager.waitFor({state: "hidden"});
    await page.evaluate(() => AtriumExtensions.setEnabled("waffle.pptx", true));

    // 5. Real multi-slide sandboxed export -> progress row, #ext-status, toast, valid .pptx bytes.
    if (profileName === "light") {
      await page.evaluate(() => {
        window.__pptxProgressSeen = {progressRow: false, extStatus: false};
        const check = () => {
          if (document.querySelector('[data-pane="slides"] .ui-progress-row')) window.__pptxProgressSeen.progressRow = true;
          const st = document.querySelector("#ext-status .ext-status-item")?.textContent || "";
          if (st.includes("Exporting PowerPoint")) window.__pptxProgressSeen.extStatus = true;
        };
        window.__pptxObs = new MutationObserver(check);
        window.__pptxObs.observe(document.body, {childList: true, subtree: true, characterData: true});
      });

      await press(exportBtn);
      await menu.waitFor();
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        menu.getByRole("menuitem", {name: "Export PowerPoint (.pptx)…", exact: true}).click()
      ]);
      assert.match(download.suggestedFilename(), /-Slides\.pptx$/);
      const dlPath = await download.path();
      const bytes = new Uint8Array(fs.readFileSync(dlPath));
      const entries = parseZip(bytes);
      assert.ok(pythonValidates(dlPath) >= 10, "every XML part parses");

      assert.ok(entries.has("[Content_Types].xml"));
      assert.ok(entries.has("ppt/presentation.xml"));
      assert.ok(entries.has("ppt/slides/slide1.xml"));
      assert.ok(entries.has("ppt/slides/slide2.xml"));
      assert.ok(entries.has("ppt/slides/slide3.xml"));
      assert.ok(entries.has("ppt/media/image1.png"));
      assert.ok(entries.has("ppt/notesSlides/notesSlide1.xml"));

      const img1 = entries.get("ppt/media/image1.png");
      assert.deepEqual([...img1.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "real PNG signature");
      assert.ok(img1.length > 1000, "high-DPI slide PNG is non-trivial");

      const slide1Rels = Buffer.from(entries.get("ppt/slides/_rels/slide1.xml.rels")).toString("utf8");
      assert.match(slide1Rels, /Target="waffle:\/\//, "waffle:// URI relationship present");

      const notes1 = Buffer.from(entries.get("ppt/notesSlides/notesSlide1.xml")).toString("utf8");
      assert.match(notes1, /Slide 1 notes &amp; &lt;details&gt;/);
      assert.match(notes1, /Second line/);

      await page.locator('.ui-toast[data-kind="ok"]').waitFor();
      const seen = await page.evaluate(() => { window.__pptxObs?.disconnect(); return window.__pptxProgressSeen; });
      assert.equal(seen.progressRow, true, "progress row appeared during export");
      assert.equal(seen.extStatus, true, "#ext-status appeared during export");

      // 6. A slide whose source is broken leaves a gap, as in the PDF export: the deck is still
      // exported, that slide says it could not be exported, and the panel reports the gap.
      await page.evaluate(async () => {
        const s0 = AtriumNavHost.project().slides[0];
        await AtriumButterEditor.apply("butter.slides.update", {
          id: s0.id,
          source: {kind: "frame", documentId: s0.source.documentId, frameId: "missing-frame-id"}
        });
      }).catch(() => {});
      await page.evaluate(() => {
        // Simulate a removed frame in the active schematic so slides.render fails cleanly.
        const d = AtriumNavHost.project().documents[0];
        const f = d.items.find(i => i.kind === "textframe" && i.role === "frame");
        AtriumNavHost.edit(() => d.items.splice(d.items.indexOf(f), 1), "Delete frame", new Set([f.id]));
      });
      await press(exportBtn);
      await menu.waitFor();
      const [gapDownload] = await Promise.all([
        page.waitForEvent("download"),
        menu.getByRole("menuitem", {name: "Export PowerPoint (.pptx)…", exact: true}).click()
      ]);
      const gapPath = await gapDownload.path();
      const gapEntries = parseZip(new Uint8Array(fs.readFileSync(gapPath)));
      assert.ok(pythonValidates(gapPath) >= 10);
      const gapSlides = [...gapEntries.keys()].filter(n => /^ppt\/slides\/slide\d+\.xml$/.test(n));
      assert.equal(gapSlides.length, 3, "the broken slide keeps its place");
      assert.ok(gapSlides.some(n => /could not be exported/.test(Buffer.from(gapEntries.get(n)).toString("utf8"))));
      const gapNotice = pane.locator('.ui-notice[data-tone="warning"]', {hasText: "Exported with gaps."});
      await gapNotice.waitFor();
      assert.match(await gapNotice.textContent(), /not exported/);
      await page.evaluate(() => AtriumNavHost.act("undo"));

      // 7. Empty deck behavior.
      await page.evaluate(async () => {
        for (const s of [...AtriumNavHost.project().slides]) await AtriumButterEditor.apply("butter.slides.remove", {id: s.id});
      });
      await pane.locator(".ui-empty", {hasText: "No slides"}).waitFor();
      assert.equal(await exportBtn.isDisabled(), true);
      const emptyRes = await page.evaluate(() => AtriumExtensions.execute("pptx.exportSlides"));
      assert.deepEqual(emptyRes, {exported: false, cancelled: false});
      await page.waitForFunction(() => (document.getElementById("status")?.textContent || "").includes("Add at least one slide"));
    }

    assert.deepEqual(page.errors, []);
    console.log(`PASS browser-pptx-export (${profileName})`);
  } finally {
    await context.close();
  }
}

module.exports = async function pptxBrowser(browser) {
  for (const profile of ["light", "dark", "touch"]) {
    await verifyProfile(browser, profile);
  }
};

if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  (async () => {
    const browser = await chromium.launch({
      ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"}),
      args: ["--allow-file-access-from-files"]
    });
    try { await module.exports(browser); } finally { await browser.close(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
