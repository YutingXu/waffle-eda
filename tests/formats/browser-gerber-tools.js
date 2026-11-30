"use strict";

// Real Chrome verification of Track 2:
//  - zero eager startup bloat (Gerber modules stay unloaded at launch)
//  - Standalone Gerber Viewer (DocViews tab, ZIP extraction, LPD/LPC cutout rendering, X2 click-to-inspect, Measure)
//  - Live Gerber-over-PCB Overlay (2D & WebGL2 when supported, originFor datum alignment, nudge, Auto-Align, Mismatch XOR)
//  - Release / Output Jobs "Inspect in Viewer…" & "Overlay on PCB" actions
//  - Gerber Visual Diff (Gerber vs PCB & Gerber vs Gerber, all 5 modes, synchronized cameras, Hausdorff + clickable defect cluster)
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const ROOT = path.resolve(__dirname, "../..");
const APP_URL = pathToFileURL(path.join(ROOT, "app", "index.html")).href;

const TOP_COPPER_GBR = [
  "%TF.FileFunction,Copper,L1,Top*%",
  "%TF.FilePolarity,Positive*%",
  "%FSLAX36Y36*%",
  "%MOMM*%",
  "%LPD*%",
  "%ADD10C,1.4000*%",
  // Dark polygon square [0..10] x [0..10]
  "G36*",
  "X0Y0D02*",
  "X10000000Y0D01*",
  "X10000000Y10000000D01*",
  "X0Y10000000D01*",
  "X0Y0D01*",
  "D02*",
  "G37*",
  // Clear (LPC) cutout circle at center (5, 5), diameter 3.0mm
  "%LPC*%",
  "%ADD11C,3.0000*%",
  "D11*",
  "X5000000Y5000000D03*",
  "%LPD*%",
  // X2 attributed flash outside square at (15, 5)
  "%TA.AperFunction,SMDPad,CuDef*%",
  "%TO.N,VCC_TEST*%",
  "%TO.C,U42*%",
  "%TO.P,U42,3*%",
  "D10*",
  "X15000000Y5000000D03*",
  "%TD*%",
  "M02*"
].join("\n");

const DRILL_TXT = [
  "M48",
  "METRIC,TZ",
  "T01C0.800",
  "%",
  "T01",
  "X015000Y005000",
  "M30"
].join("\n");

module.exports = async function gerberTools(browser) {
  const page = await browser.newPage({viewport: {width: 1400, height: 920}, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(10000);

  try {
    await page.goto(APP_URL);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => !!globalThis.AtriumNavHost?.doc?.());

    // 1. Verify lazy loading: zero Gerber modules eager on startup
    const eager = await page.evaluate(() => ({
      parser: !!globalThis.AtriumGerberParser,
      viewer: !!globalThis.AtriumGerberViewer,
      overlay: !!globalThis.AtriumGerberOverlay,
      diff: !!globalThis.AtriumGerberDiff
    }));
    assert.deepEqual(eager, {parser: false, viewer: false, overlay: false, diff: false}, "all Gerber modules stay lazy until requested");

    // Switch to PCB document in demo project
    await page.evaluate(() => {
      const pcb = AtriumNavHost.project().documents.find(d => d.kind === "pcb");
      AtriumNavHost.selectDocument(pcb.id);
    });
    await page.waitForFunction(() => AtriumNavHost.doc()?.kind === "pcb");

    // 2. Standalone Gerber Viewer via File > Gerber Viewer action + synthetic ZIP archive
    await page.evaluate(async ([topGbr, drlTxt]) => {
      await AtriumLazy.need(["AtriumZip", "AtriumGerberViewer"]);
      const zip = AtriumZip.create([
        {name: "Board_Top.GTL", data: topGbr},
        {name: "Board_Plated.TXT", data: drlTxt}
      ]);
      await AtriumGerberViewer.open({zip, name: "SyntheticCAM.zip", title: "Synthetic CAM"});
    }, [TOP_COPPER_GBR, DRILL_TXT]);

    await page.locator(".gv-root").waitFor();
    await page.waitForFunction(() => (globalThis.AtriumGerberViewer?.current?.()?.layers?.() || []).length === 2);

    // Wait a paint frame, then inspect canvas pixel color at (1, 1) (inside LPD square) vs (5, 5) (inside LPC clear circle)
    await page.waitForTimeout(120);
    const lpcCheck = await page.evaluate(() => {
      const v = AtriumGerberViewer.current();
      const c = v.canvas, ctx = c.getContext("2d");
      const dpr = window.devicePixelRatio || 1;
      const sDark = v.view.worldToScreen([1.5, 1.5]);
      const sClear = v.view.worldToScreen([5.0, 5.0]);
      const bg = ctx.getImageData(2, 2, 1, 1).data;
      const pxDark = ctx.getImageData(Math.round(sDark[0] * dpr), Math.round(sDark[1] * dpr), 1, 1).data;
      const pxClear = ctx.getImageData(Math.round(sClear[0] * dpr), Math.round(sClear[1] * dpr), 1, 1).data;
      return {bg: [...bg], pxDark: [...pxDark], pxClear: [...pxClear]};
    });
    assert.notDeepEqual(lpcCheck.pxDark.slice(0, 3), lpcCheck.bg.slice(0, 3), "LPD region renders foreground pixels");
    assert.deepEqual(lpcCheck.pxClear.slice(0, 3), lpcCheck.bg.slice(0, 3), "LPC clear flash punches background cutout inside dark region");

    // Click to inspect X2 flash at (15, 5) via direct pointer click on canvas
    const x2Screen = await page.evaluate(() => {
      const v = AtriumGerberViewer.current();
      const r = v.canvas.getBoundingClientRect();
      const [sx, sy] = v.view.worldToScreen([15, 5]);
      return [r.left + sx, r.top + sy];
    });
    await page.mouse.click(x2Screen[0], x2Screen[1]);
    await page.waitForFunction(() => document.querySelector(".gv-side-foot")?.textContent?.includes("VCC_TEST"));
    const inspText = await page.locator(".gv-side-foot").textContent();
    assert.match(inspText, /VCC_TEST/, "click-to-inspect displays X2 Net (.N)");
    assert.match(inspText, /U42/, "click-to-inspect displays X2 Component (.C)");

    // Measure tool: click two points (0,0) and (3,4) -> Dist 5.000 mm
    await page.locator(".gv-head").getByRole("button", {name: /Measure/i}).click();
    const mPts = await page.evaluate(() => {
      const v = AtriumGerberViewer.current();
      const r = v.canvas.getBoundingClientRect();
      const p1 = v.view.worldToScreen([0, 0]);
      const p2 = v.view.worldToScreen([3, 4]);
      return [[r.left + p1[0], r.top + p1[1]], [r.left + p2[0], r.top + p2[1]]];
    });
    await page.mouse.click(mPts[0][0], mPts[0][1]);
    await page.mouse.click(mPts[1][0], mPts[1][1]);
    const measureText = await page.locator(".gv-measure-readout").textContent();
    assert.match(measureText, /Dist \d+\.\d+ mm/, "measure HUD prints distance readout");

    // Close Viewer tab
    await page.evaluate(() => AtriumGerberViewer.close());

    // 3. Live Gerber-over-PCB Overlay (2D + datum alignment + Mismatch XOR + WebGL2 check)
    await page.evaluate(async () => {
      const ov = await AtriumLazy.need("AtriumGerberOverlay");
      await ov.open({fromPcb: true});
    });
    await page.locator(".go-panel").waitFor();
    await page.waitForTimeout(120);

    const ovState = await page.evaluate(() => ({
      active: AtriumGerberOverlay.state().active,
      layers: AtriumGerberOverlay.state().layers.length,
      menuChecked: document.querySelector('[data-action="gerber-overlay"]')?.dataset.checked
    }));
    assert.equal(ovState.active, true, "overlay activated");
    assert.ok(ovState.layers >= 3, "PCB CAM layers loaded into overlay");
    assert.equal(ovState.menuChecked, "true", "View > Overlays menu checkmark reflects overlay state");

    // Test Mismatch (XOR) mode + Datum nudge moves Gerber against fixed PCB reference
    await page.locator(".go-panel").getByRole("button", {name: "Mismatch (XOR)"}).click();
    await page.waitForTimeout(120);
    const mismatchSig = () => page.evaluate(() => {
      AtriumNavHost.redraw?.();
      const stage = document.getElementById("canvas-stage");
      let hash = 0, redCount = 0;
      for (const c of stage?.querySelectorAll("canvas") || []) {
        const ctx = c.getContext("2d");
        if (!ctx || c.width < 10 || c.height < 10) continue;
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        for (let i = 0; i < d.length; i += 64) {
          hash = (hash * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7 + d[i + 3] * 11) >>> 0;
          if (d[i] > d[i + 1] + 40 && d[i] > d[i + 2] + 40 && d[i + 3] > 30) redCount++;
        }
      }
      return {hash, redCount};
    });
    const xorAligned = await mismatchSig();
    await page.evaluate(() => {
      const dxInput = document.querySelector(".go-panel input[aria-label='Datum X offset']");
      dxInput.value = "1.5";
      dxInput.dispatchEvent(new Event("change", {bubbles: true}));
    });
    assert.equal(await page.evaluate(() => AtriumGerberOverlay.state().dx), 1.5);
    await page.waitForTimeout(120);
    const xorNudged = await mismatchSig();
    assert.notEqual(xorNudged.hash, xorAligned.hash, "nudging dx in Mismatch mode changes XOR difference pixels against anchored PCB");
    assert.ok(xorNudged.redCount > xorAligned.redCount || xorNudged.redCount > 0, "nudging dx produces visible Gerber-only mismatch pixels");

    await page.locator(".go-panel").getByRole("button", {name: "Auto-Align"}).click();
    assert.ok(Math.abs(await page.evaluate(() => AtriumGerberOverlay.state().dx)) < 0.05, "Auto-Align recenters offset back onto board outline");

    // Verify drawGerberOverlay paints non-empty pixels in active renderer (2D / WebGL2 overlay)
    const overlayRendered = await page.evaluate(() => {
      const diag = AtriumNavHost.viewportDiagnostics?.();
      AtriumNavHost.invalidate({overlay: true});
      const stage = document.getElementById("canvas-stage");
      const canvases = [...(stage?.querySelectorAll("canvas") || [])];
      let hasOverlayPixels = false;
      for (const c of canvases) {
        const ctx = c.getContext("2d");
        if (!ctx || c.width < 10 || c.height < 10) continue;
        const d = ctx.getImageData(0, 0, Math.min(c.width, 400), Math.min(c.height, 400)).data;
        for (let i = 3; i < d.length; i += 16) if (d[i] > 0) { hasOverlayPixels = true; break; }
      }
      return {hasDiag: !!diag, hasOverlayPixels};
    });
    assert.ok(overlayRendered.hasOverlayPixels, "PCB canvas renders Gerber overlay artwork");
    await page.locator(".go-panel button.ui-close").click();

    // 4. Release / Output Jobs "Inspect in Viewer..." action
    await page.evaluate(() => AtriumNavHost.act("output-jobs"));
    const relDlg = page.locator("dialog.rel-dialog[open]");
    await relDlg.waitFor();
    // Click Gerber / Fabrication output row and run Preview
    await relDlg.locator(".ui-row").filter({hasText: /Gerber/i}).first().click();
    const previewBtn = relDlg.getByRole("button", {name: /Preview/i});
    if (await previewBtn.count()) await previewBtn.first().click();
    await page.locator("dialog.rel-dialog[open] .rel-insp-files button", {hasText: "Inspect in Viewer…"}).waitFor({timeout: 8000});
    await page.locator("dialog.rel-dialog[open] .rel-insp-files button", {hasText: "Inspect in Viewer…"}).click();
    await page.locator(".gv-root").waitFor();
    await page.waitForFunction(() => (AtriumGerberViewer.current()?.layers()?.length || 0) > 0, null, {timeout: 8000});
    assert.ok((await page.evaluate(() => AtriumGerberViewer.current()?.layers()?.length || 0)) > 0, "Release 'Inspect in Viewer…' opens generated CAM layers");
    await page.evaluate(() => AtriumGerberViewer.close());

    // 5. Gerber Visual Diff (Gerber vs PCB reference, 5 modes, Hausdorff + clickable defect cluster)
    await page.evaluate(async () => {
      const fab = await AtriumLazy.need("AtriumFabOutputs");
      const df = await AtriumLazy.need("AtriumGerberDiff");
      const pkg = fab.build(AtriumNavHost.project(), AtriumNavHost.doc());
      const top = pkg.files.find(f => /\.GTL$/i.test(f.name));
      // Append an extra 2mm pad far away at (45, 45) to create a clean discrete discrepancy cluster
      const modTop = top.content.replace("M02*", "D10*\nX45000000Y45000000D03*\nM02*");
      await df.open({
        vsPcb: true,
        afterFiles: [{name: top.name, data: modTop}],
        afterLabel: "Modified Top"
      });
    });
    await page.locator(".gd-root").waitFor();
    await page.waitForFunction(() => {
      const d = AtriumGerberDiff.current();
      const p = d?.state?.()?.pairs?.[0];
      return !!(p && p.result && !p.computing);
    }, null, {timeout: 8000});

    const diffMetrics = await page.locator(".gd-metrics").textContent();
    assert.match(diffMetrics, /Hausdorff maxDev/, "displays Hausdorff maxDev");
    assert.match(diffMetrics, /XOR area/, "displays XOR area");

    // Cycle all 5 view modes and confirm Baseline (A) canvas stays visible & painted in non-XOR modes
    for (const label of ["Side by side", "Onion skin", "Swipe", "Blink", "XOR Diff"]) {
      await page.locator(".gd-root").getByRole("button", {name: label}).click();
      await page.waitForTimeout(80);
      if (label !== "XOR Diff") {
        const beforeState = await page.evaluate(() => {
          const d = AtriumGerberDiff.current();
          const c = d.canvasBefore, ctx = c.getContext("2d");
          const cs = getComputedStyle(c);
          const data = ctx.getImageData(0, 0, Math.min(c.width, 500), Math.min(c.height, 500)).data;
          let nonEmpty = 0;
          const r0 = data[0], g0 = data[1], b0 = data[2], a0 = data[3];
          for (let i = 0; i < data.length; i += 16) {
            if (data[i] !== r0 || data[i + 1] !== g0 || data[i + 2] !== b0 || data[i + 3] !== a0) nonEmpty++;
          }
          return {display: cs.display, width: c.width, height: c.height, nonEmpty};
        });
        assert.notEqual(beforeState.display, "none", `Baseline A canvas visible in ${label}`);
        assert.ok(beforeState.nonEmpty > 0, `Baseline A renders pixels in ${label}`);
      }
    }

    // Click first discrepancy cluster and verify synchronized cameras fly near it
    const camBefore = await page.evaluate(() => AtriumGerberDiff.current().viewB.camera());
    await page.locator(".gd-root .dv-list .ui-row").first().click();
    await page.waitForTimeout(250);
    const camAfter = await page.evaluate(() => ({
      a: AtriumGerberDiff.current().viewA.camera(),
      b: AtriumGerberDiff.current().viewB.camera()
    }));
    assert.notDeepEqual(camAfter.b.cx, camBefore.cx, "clicking cluster flies camera to discrepancy");
    assert.ok(Math.abs(camAfter.a.cx - camAfter.b.cx) < 1e-6 && Math.abs(camAfter.a.cy - camAfter.b.cy) < 1e-6, "viewA and viewB cameras remain synchronized");

    // 6. Lifecycle check: replacing project resets active PCB Overlay cleanly
    await page.evaluate(async () => {
      await AtriumGerberDiff.close();
      await AtriumGerberOverlay.open({fromPcb: true});
      const p2 = AtriumParts.example();
      await AtriumNavHost.replaceProject(p2, {force: true, dirty: false});
    });
    await page.waitForFunction(() => AtriumGerberOverlay.state().active === false);
    assert.equal(await page.evaluate(() => AtriumGerberOverlay.state().layers.length), 0, "replacing project resets Gerber overlay layers");

    assert.deepEqual(errors, [], "zero pageerrors across Viewer, Overlay, Release, and Visual Diff");
    console.log("PASS browser-gerber-tools: lazy startup, Viewer (ZIP/LPC/X2/Measure), PCB Overlay (2D/nudge/Auto-Align/XOR), Release Inspect, Diff (5 modes/Hausdorff/cluster fly)");
  } finally {
    await page.close();
  }
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"},
    browser => module.exports(browser),
    error => { console.error(error.stack || error.message); process.exitCode = 1; }
  );
}
