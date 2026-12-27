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
    await page.waitForFunction(() => !document.querySelector("dialog.sp-dialog[open]") && !!globalThis.WaffleNavHost?.doc?.());

    // 1. Verify lazy loading: zero Gerber & GPU modules eager on startup
    const eager = await page.evaluate(() => ({
      parser: !!globalThis.WaffleGerberParser,
      viewer: !!globalThis.WaffleGerberViewer,
      overlay: !!globalThis.WaffleGerberOverlay,
      diff: !!globalThis.WaffleGerberDiff,
      gpu: !!globalThis.WaffleCanvasGPU
    }));
    assert.deepEqual(eager, {parser: false, viewer: false, overlay: false, diff: false, gpu: false}, "all Gerber and GPU modules stay lazy until requested");

    // Switch to PCB document in demo project
    await page.evaluate(() => {
      const pcb = WaffleNavHost.project().documents.find(d => d.kind === "pcb");
      WaffleNavHost.selectDocument(pcb.id);
    });
    await page.waitForFunction(() => WaffleNavHost.doc()?.kind === "pcb");

    // 2. Standalone Gerber Viewer via synthetic ZIP archive (GPU when WebGL2 available + 2D toggle)
    await page.evaluate(async ([topGbr, drlTxt]) => {
      await WaffleLazy.need(["WaffleZip", "WaffleGerberViewer"]);
      const zip = WaffleZip.create([
        {name: "Board_Top.GTL", data: topGbr},
        {name: "Board_Plated.TXT", data: drlTxt}
      ]);
      await WaffleGerberViewer.open({zip, name: "SyntheticCAM.zip", title: "Synthetic CAM"});
    }, [TOP_COPPER_GBR, DRILL_TXT]);

    await page.locator(".gv-root").waitFor();
    await page.waitForFunction(() => (globalThis.WaffleGerberViewer?.current?.()?.layers?.() || []).length === 2);

    const hasWebGL2 = await page.evaluate(() => {
      if (typeof WebGL2RenderingContext !== "function") return false;
      const c = document.createElement("canvas");
      return !!c.getContext("webgl2");
    });
    const autoGpu = await page.evaluate(() => !!WaffleCanvasGPUPref?.decision?.(true)?.use);

    const readViewerLpc = () => page.evaluate(() => {
      const v = WaffleGerberViewer.current();
      const c = v.composite(), ctx = c.getContext("2d");
      const dpr = window.devicePixelRatio || 1;
      const sDark = v.view.worldToScreen([1.5, 1.5]);
      const sClear = v.view.worldToScreen([5.0, 5.0]);
      const bg = ctx.getImageData(2, 2, 1, 1).data;
      const pxDark = ctx.getImageData(Math.round(sDark[0] * dpr), Math.round(sDark[1] * dpr), 1, 1).data;
      const pxClear = ctx.getImageData(Math.round(sClear[0] * dpr), Math.round(sClear[1] * dpr), 1, 1).data;
      return {renderer: v.renderer(), bg: [...bg], pxDark: [...pxDark], pxClear: [...pxClear]};
    });

    await page.waitForTimeout(120);
    if (autoGpu) {
      const lpcGpu = await readViewerLpc();
      assert.equal(lpcGpu.renderer, "gpu", "Gerber Viewer uses GPU renderer when hardware WebGL2 is available");
      assert.notDeepEqual(lpcGpu.pxDark.slice(0, 3), lpcGpu.bg.slice(0, 3), "GPU LPD region renders foreground pixels");
      assert.deepEqual(lpcGpu.pxClear.slice(0, 3), lpcGpu.bg.slice(0, 3), "GPU LPC clear flash punches background cutout inside dark region");
    } else if (hasWebGL2) {
      await page.evaluate(() => WaffleCanvasGPU.enable(true));
      await page.waitForTimeout(80);
      const lpcGpu = await readViewerLpc();
      assert.equal(lpcGpu.renderer, "gpu", "Gerber Viewer switches to GPU renderer when WebGL2 is enabled");
      assert.notDeepEqual(lpcGpu.pxDark.slice(0, 3), lpcGpu.bg.slice(0, 3), "GPU LPD region renders foreground pixels");
      assert.deepEqual(lpcGpu.pxClear.slice(0, 3), lpcGpu.bg.slice(0, 3), "GPU LPC clear flash punches background cutout inside dark region");
    }

    // Switch cleanly to 2D via WaffleCanvasGPU.enable(false) and verify 2D fallback parity
    await page.evaluate(() => WaffleCanvasGPU.enable(false));
    await page.waitForTimeout(80);
    const lpc2d = await readViewerLpc();
    assert.equal(lpc2d.renderer, "2d", "Gerber Viewer switches cleanly to 2D via WaffleCanvasGPU.enable(false)");
    assert.notDeepEqual(lpc2d.pxDark.slice(0, 3), lpc2d.bg.slice(0, 3), "2D fallback LPD region renders foreground pixels");
    assert.deepEqual(lpc2d.pxClear.slice(0, 3), lpc2d.bg.slice(0, 3), "2D fallback LPC clear flash punches background cutout inside dark region");

    // Restore preference / GPU mode
    await page.evaluate(() => WaffleCanvasGPU.enable(null));
    await page.waitForTimeout(80);
    if (autoGpu) {
      assert.equal(await page.evaluate(() => WaffleGerberViewer.current().renderer()), "gpu", "Gerber Viewer switches back to GPU via WaffleCanvasGPU.enable(null)");
    } else if (hasWebGL2) {
      await page.evaluate(() => WaffleCanvasGPU.enable(true));
      await page.waitForTimeout(80);
    }

    // Verify GPU multi-ring macro (%AM code 6 Moire) + hairline circle + WaffleCanvasGPU.reset() recovery
    if (autoGpu || hasWebGL2) {
      await page.evaluate(() => WaffleCanvasGPU.reset());
      await page.waitForTimeout(80);
      const afterReset = await readViewerLpc();
      assert.equal(afterReset.renderer, "gpu", "Gerber Viewer restores GPU surface after WaffleCanvasGPU.reset()");
      assert.notDeepEqual(afterReset.pxDark.slice(0, 3), afterReset.bg.slice(0, 3), "post-reset GPU LPD region renders foreground pixels");
      assert.deepEqual(afterReset.pxClear.slice(0, 3), afterReset.bg.slice(0, 3), "post-reset GPU LPC clear flash punches cutout");

      const macroCheck = await page.evaluate(async () => {
        const v = WaffleGerberViewer.current();
        const moireGbr = [
          "%FSLAX36Y36*%", "%MOMM*%", "%LPD*%",
          "%AMMOIRE6*6,0,0,6,0.6,0.8,2,0,0,0*%",
          "%ADD12MOIRE6*%",
          "%ADD13C,0.0100*%",
          "D12*", "X25000000Y5000000D03*",
          "D13*", "X32000000Y5000000D03*",
          "M02*"
        ].join("\n");
        await v.loadFiles([{name: "MacroTest.GTL", data: moireGbr}]);
        const c = v.composite(), ctx = c.getContext("2d");
        const dpr = window.devicePixelRatio || 1;
        const sample = (wx, wy) => {
          const [sx, sy] = v.view.worldToScreen([wx, wy]);
          return [...ctx.getImageData(Math.floor(sx * dpr), Math.floor(sy * dpr), 1, 1).data].slice(0, 3);
        };
        const bg = [...ctx.getImageData(2, 2, 1, 1).data].slice(0, 3);
        return {
          renderer: v.renderer(),
          bg,
          ring: sample(27.7, 5),
          gap: sample(27.0, 5),
          centerHole: sample(25.0, 5),
          hairline: sample(32.0, 5)
        };
      });
      assert.equal(macroCheck.renderer, "gpu", "Moire macro check runs on GPU");
      assert.notDeepEqual(macroCheck.ring, macroCheck.bg, "Moire outer ring renders foreground in GPU");
      assert.deepEqual(macroCheck.gap, macroCheck.bg, "Moire multi-ring hole gap stays background in GPU");
      assert.deepEqual(macroCheck.centerHole, macroCheck.bg, "Moire center hole stays background in GPU");
      assert.notDeepEqual(macroCheck.hairline, macroCheck.bg, "Subpixel hairline circle remains visible in GPU");

      // Context restore + WaffleCanvasGPU.reset() before draw must recover cleanly without null.ownerDocument throw
      const restoreResetOk = await page.evaluate(async () => {
        const v = WaffleGerberViewer.current();
        const glEl = v.canvas.parentElement?.querySelector(".atrium-gpu-board");
        if (!glEl) return {ok: false, reason: "missing .atrium-gpu-board"};
        glEl.dispatchEvent(new Event("webglcontextlost", {cancelable: true}));
        glEl.dispatchEvent(new Event("webglcontextrestored"));
        WaffleCanvasGPU.reset();
        const c = v.composite();
        return {ok: !!c && v.renderer() === "gpu", w: c?.width || 0};
      });
      assert.ok(restoreResetOk.ok && restoreResetOk.w > 0, "context restore followed by WaffleCanvasGPU.reset() recovers cleanly");

      // Bounded LRU cache eviction in glCamCaches frees old GPU buffers when budget is exceeded
      const cacheEvicted = await page.evaluate(async () => {
        const v = WaffleGerberViewer.current();
        const proto = WebGL2RenderingContext.prototype;
        const origDelete = proto.deleteBuffer;
        let deleted = 0;
        proto.deleteBuffer = function(...args) { deleted++; return origDelete.apply(this, args); };
        const prevBudget = globalThis.__waffleCamCacheMB;
        globalThis.__waffleCamCacheMB = 0.002; // 2 KiB cap to force LRU eviction across loads
        try {
          const makePoly = off => {
            const lines = ["%FSLAX36Y36*%", "%MOMM*%", "%LPD*%"];
            for (let i = 0; i < 60; i++) {
              const x0 = (off + i * 2) * 1e6, x1 = x0 + 1e6;
              lines.push("G36*", `X${x0}Y0D02*`, `X${x1}Y0D01*`, `X${x1}Y1000000D01*`, `X${x0}Y1000000D01*`, `X${x0}Y0D01*`, "D02*", "G37*");
            }
            lines.push("M02*");
            return lines.join("\n");
          };
          await v.loadFiles([{name: "CacheA.GTL", data: makePoly(0)}]);
          v.composite();
          const delBefore = deleted;
          await v.loadFiles([{name: "CacheB.GTL", data: makePoly(40)}]);
          v.composite();
          return {evicted: deleted > delBefore};
        } finally {
          proto.deleteBuffer = origDelete;
          if (prevBudget === undefined) delete globalThis.__waffleCamCacheMB;
          else globalThis.__waffleCamCacheMB = prevBudget;
        }
      });
      assert.ok(cacheEvicted.evicted, "glCamCaches LRU eviction deletes old GPU buffers under budget pressure");

      // Initial initSurfGl() failure falls back cleanly to 2D without throwing or leaving an orphan canvas
      const initFallbackOk = await page.evaluate(ag => {
        const host = document.createElement("div");
        host.style.cssText = "position:fixed;left:-1000px;top:0;width:120px;height:120px";
        const cv = document.createElement("canvas");
        cv.width = 120; cv.height = 120;
        host.append(cv);
        document.body.append(host);
        const origCreateProgram = WebGL2RenderingContext.prototype.createProgram;
        WebGL2RenderingContext.prototype.createProgram = () => { throw Error("simulated shader failure"); };
        try {
          const surf = WaffleCanvasGPU.createCamSurface(cv);
          const ok = surf.render([{visible: true, shapes: [{k: "circle", x: 0, y: 0, r: 1, dark: true}], color: "#fff", opacity: 1}], {cx: 0, cy: 0, scale: 10, dpr: 1});
          const orphans = host.querySelectorAll(".atrium-gpu-board").length;
          surf.dispose();
          return {ok, orphans};
        } finally {
          WebGL2RenderingContext.prototype.createProgram = origCreateProgram;
          host.remove();
          WaffleCanvasGPU.enable(ag ? null : true);
        }
      }, autoGpu);
      assert.equal(initFallbackOk.ok, false, "initSurfGl failure returns false for clean 2D fallback");
      assert.equal(initFallbackOk.orphans, 0, "initSurfGl failure removes orphaned .atrium-gpu-board canvas");

      // Reload original ZIP so click-to-inspect & measure checks below see the 2-layer ZIP
      await page.evaluate(async ([topGbr, drlTxt]) => {
        const zip = WaffleZip.create([{name: "Board_Top.GTL", data: topGbr}, {name: "Board_Plated.TXT", data: drlTxt}]);
        await WaffleGerberViewer.current().loadFiles([{name: "SyntheticCAM.zip", data: zip}]);
      }, [TOP_COPPER_GBR, DRILL_TXT]);
      await page.waitForFunction(() => (WaffleGerberViewer.current()?.layers() || []).length === 2);
    }

    // Click to inspect X2 flash at (15, 5) via direct pointer click on canvas
    const x2Screen = await page.evaluate(() => {
      const v = WaffleGerberViewer.current();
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
      const v = WaffleGerberViewer.current();
      const r = v.canvas.getBoundingClientRect();
      const p1 = v.view.worldToScreen([0, 0]);
      const p2 = v.view.worldToScreen([3, 4]);
      return [[r.left + p1[0], r.top + p1[1]], [r.left + p2[0], r.top + p2[1]]];
    });
    await page.mouse.click(mPts[0][0], mPts[0][1]);
    await page.mouse.move(mPts[1][0], mPts[1][1]);
    await page.mouse.click(mPts[1][0], mPts[1][1]);
    const measureText = await page.locator(".gv-measure-readout").textContent();
    assert.match(measureText, /Dist 5\.0\d\d mm/, "measure HUD prints locked 5.000 mm distance readout");

    // Close Viewer tab
    await page.evaluate(() => WaffleGerberViewer.close());

    // 3. Live Gerber-over-PCB Overlay (GPU + 2D, datum alignment, Mismatch XOR + nudge)
    // Exercise the cold first toggle via the menu action so lazy load + async open sync aria-checked.
    const menuItemState = () => page.evaluate(() => {
      const el = document.querySelector('[data-action="gerber-overlay"]');
      return {
        role: el?.getAttribute("role"),
        ariaChecked: el?.getAttribute("aria-checked"),
        menuChecked: el?.dataset.checked
      };
    });
    assert.equal((await menuItemState()).ariaChecked, "false", "Gerber Overlay starts unchecked");
    await page.evaluate(() => WaffleNavHost.act("gerber-overlay"));
    await page.locator(".go-panel").waitFor();
    await page.waitForFunction(() => globalThis.WaffleGerberOverlay?.state?.()?.active === true);
    await page.waitForTimeout(120);

    const ovState = await page.evaluate(() => ({
      active: WaffleGerberOverlay.state().active,
      layers: WaffleGerberOverlay.state().layers.length,
      role: document.querySelector('[data-action="gerber-overlay"]')?.getAttribute("role"),
      ariaChecked: document.querySelector('[data-action="gerber-overlay"]')?.getAttribute("aria-checked"),
      menuChecked: document.querySelector('[data-action="gerber-overlay"]')?.dataset.checked
    }));
    assert.equal(ovState.active, true, "overlay activated");
    assert.ok(ovState.layers >= 3, "PCB CAM layers loaded into overlay");
    assert.equal(ovState.role, "menuitemcheckbox", "View > Overlays > Gerber Overlay is a menuitemcheckbox");
    assert.equal(ovState.ariaChecked, "true", "View > Overlays > Gerber Overlay aria-checked updates after async first toggle");
    assert.equal(ovState.menuChecked, "true", "View > Overlays menu checkmark reflects overlay state");

    const sampleOverlayStage = () => page.evaluate(() => new Promise(resolve => {
      const finish = () => {
        const gpu = globalThis.WaffleCanvasGPU;
        const comp = gpu?.status?.()?.renderer === "gpu" ? gpu.composite() : null;
        const canvases = comp ? [comp] : [...(document.getElementById("canvas-stage")?.querySelectorAll("canvas") || [])];
        let hash = 0, redCount = 0, nonZeroAlpha = false;
        for (const c of canvases) {
          const ctx = c.getContext("2d");
          if (!ctx || c.width < 10 || c.height < 10) continue;
          const d = ctx.getImageData(0, 0, c.width, c.height).data;
          for (let i = 0; i < d.length; i += 64) {
            hash = (hash * 31 + d[i] + d[i + 1] * 3 + d[i + 2] * 7 + d[i + 3] * 11) >>> 0;
            if (d[i] > d[i + 1] + 40 && d[i] > d[i + 2] + 40 && d[i + 3] > 30) redCount++;
            if (d[i + 3] > 0) nonZeroAlpha = true;
          }
        }
        resolve({hash, redCount, nonZeroAlpha, renderer: gpu?.status?.()?.renderer || "2d", activeGpuOverlay: !!gpu?.hasActiveCamOverlay?.(WaffleNavHost.doc())});
      };
      const off = WaffleNavHost.on?.("frame", () => { off?.(); finish(); });
      WaffleNavHost.redraw?.();
      if (!off) requestAnimationFrame(finish);
    }));

    // Test Mismatch (XOR) mode + Datum nudge moves Gerber against fixed PCB reference in GPU mode
    await page.locator(".go-panel").getByRole("radio", {name: "Mismatch (XOR)"}).click();
    await page.waitForTimeout(120);
    const xorAligned = await sampleOverlayStage();
    if (autoGpu || hasWebGL2) {
      assert.equal(xorAligned.renderer, "gpu", "Live Gerber Overlay uses GPU renderer when WebGL2 is enabled");
      assert.equal(xorAligned.activeGpuOverlay, true, "WaffleCanvasGPU reports active CAM overlay");
    }
    await page.evaluate(() => {
      const dxInput = document.querySelector(".go-panel input[aria-label='Datum X offset']");
      dxInput.value = "1.5";
      dxInput.dispatchEvent(new Event("change", {bubbles: true}));
    });
    assert.equal(await page.evaluate(() => WaffleGerberOverlay.state().dx), 1.5);
    await page.waitForTimeout(120);
    const xorNudged = await sampleOverlayStage();
    assert.notEqual(xorNudged.hash, xorAligned.hash, "nudging dx in Mismatch mode changes XOR difference pixels against anchored PCB");
    assert.ok(xorNudged.redCount > xorAligned.redCount || xorNudged.redCount > 0, "nudging dx produces visible Gerber-only mismatch pixels");

    // Verify 2D fallback mode for overlay too
    await page.evaluate(() => WaffleCanvasGPU.enable(false));
    await page.waitForTimeout(80);
    const xor2d = await sampleOverlayStage();
    assert.equal(xor2d.renderer, "2d", "Overlay falls back cleanly to 2D via WaffleCanvasGPU.enable(false)");
    assert.ok(xor2d.nonZeroAlpha, "2D fallback overlay renders visible artwork");

    // Restore GPU mode
    await page.evaluate(([ag, hw]) => WaffleCanvasGPU.enable(ag ? null : hw ? true : null), [autoGpu, hasWebGL2]);
    await page.waitForTimeout(80);

    await page.locator(".go-panel").getByRole("button", {name: "Auto-Align"}).click();
    assert.ok(Math.abs(await page.evaluate(() => WaffleGerberOverlay.state().dx)) < 0.05, "Auto-Align recenters offset back onto board outline");

    // Verify Tint mode renders cleanly in GPU mode and projected panel docs stay excluded like 2D
    await page.locator(".go-panel").getByRole("radio", {name: "Tint"}).click();
    await page.waitForTimeout(80);
    const overlayRendered = await sampleOverlayStage();
    assert.ok(overlayRendered.nonZeroAlpha, "PCB canvas renders Gerber overlay artwork");
    const panelExcluded = await page.evaluate(() => WaffleCanvasGPU.hasActiveCamOverlay({id: "panel-1:view", kind: "pcb", panelView: "panel-1"}));
    assert.equal(panelExcluded, false, "projected panel documents do not receive GPU Gerber Overlay");
    await page.evaluate(() => WaffleNavHost.act("gerber-overlay"));
    assert.deepEqual(await menuItemState(), {role: "menuitemcheckbox", ariaChecked: "false", menuChecked: "false"}, "toggling Gerber Overlay off clears aria-checked");

    // 4. Release / Output Jobs "Inspect in Viewer..." action
    await page.evaluate(() => WaffleNavHost.act("output-jobs"));
    const relDlg = page.locator("dialog.rel-dialog[open]");
    await relDlg.waitFor();
    // Click Gerber / Fabrication output row and run Preview
    await relDlg.locator(".ui-row").filter({hasText: /Gerber/i}).first().click();
    const previewBtn = relDlg.getByRole("button", {name: /Preview/i});
    if (await previewBtn.count()) await previewBtn.first().click();
    const inspect = relDlg.locator(".rel-insp-files button", {hasText: "Inspect in viewer…"});
    await inspect.waitFor({timeout: 8000});
    // Preview replaces the inspector buttons as files arrive. Pick the live button
    // and change selection in the same task, before the viewer module resolves.
    const launched = await relDlg.evaluate(async dialog => {
      const lazy = WaffleLazy, button = [...dialog.querySelectorAll(".rel-insp-files button")]
        .find(node => node.textContent.includes("Inspect in viewer…"));
      let opened = false;
      try {
        globalThis.WaffleLazy = {...lazy, need:name => name === "WaffleGerberViewer"
          ? Promise.resolve({open() { opened = true; }}) : lazy.need(name)};
        button.click();
        dialog.querySelector('.rel-output[aria-selected="false"]').click();
        await Promise.resolve();
        return opened;
      } finally { globalThis.WaffleLazy = lazy; }
    });
    assert.equal(launched, false, "changing inspector cancels the pending launch");
    await relDlg.locator(".rel-output").filter({hasText:/Gerber/i}).first().click();
    await inspect.click();
    await page.locator(".gv-root").waitFor();
    await page.waitForFunction(() => (WaffleGerberViewer.current()?.layers()?.length || 0) > 0, null, {timeout: 8000});
    assert.ok((await page.evaluate(() => WaffleGerberViewer.current()?.layers()?.length || 0)) > 0, "Release 'Inspect in Viewer…' opens generated CAM layers");
    await page.evaluate(() => WaffleGerberViewer.close());

    // 5. Gerber Visual Diff (Gerber vs PCB reference, all 5 modes in GPU + 2D, Hausdorff + clickable defect cluster)
    await page.evaluate(async () => {
      const fab = await WaffleLazy.need("WaffleFabOutputs");
      const df = await WaffleLazy.need("WaffleGerberDiff");
      const pkg = fab.build(WaffleNavHost.project(), WaffleNavHost.doc());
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
      const d = WaffleGerberDiff.current();
      const p = d?.state?.()?.pairs?.[0];
      return !!(p && p.result && !p.computing);
    }, null, {timeout: 8000});

    if (autoGpu || hasWebGL2) {
      assert.equal(await page.evaluate(() => WaffleGerberDiff.current().renderer()), "gpu", "Gerber Visual Diff uses GPU renderer when WebGL2 is enabled");
    }

    const diffMetrics = await page.locator(".gd-metrics").textContent();
    assert.match(diffMetrics, /Hausdorff maxDev/, "displays Hausdorff maxDev");
    assert.match(diffMetrics, /XOR area/, "displays XOR area");

    // Cycle all 5 view modes and confirm Baseline (A) and Target (B) composited canvases render in GPU mode
    for (const label of ["Side by side", "Onion skin", "Swipe", "Blink", "XOR Diff"]) {
      await page.locator(".gd-root").getByRole("radio", {name: label}).click();
      await page.waitForTimeout(80);
      if (label !== "XOR Diff") {
        const beforeState = await page.evaluate(() => {
          const d = WaffleGerberDiff.current();
          const c = d.composite("before"), ctx = c.getContext("2d");
          const cs = getComputedStyle(d.canvasBefore);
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
      } else {
        const xorState = await page.evaluate(() => {
          const d = WaffleGerberDiff.current();
          const c = d.composite("after"), ctx = c.getContext("2d");
          const data = ctx.getImageData(0, 0, c.width, c.height).data;
          let nonEmpty = 0;
          const r0 = data[0], g0 = data[1], b0 = data[2], a0 = data[3];
          for (let i = 0; i < data.length; i += 16) {
            if (data[i] !== r0 || data[i + 1] !== g0 || data[i + 2] !== b0 || data[i + 3] !== a0) nonEmpty++;
          }
          return {renderer: d.renderer(), nonEmpty};
        });
        assert.ok(xorState.nonEmpty > 0, "XOR Diff renders visible pixels in GPU mode");
      }
    }

    // Restore preference before closing
    await page.evaluate(() => WaffleCanvasGPU.enable(null));

    // Click first discrepancy cluster and verify synchronized cameras fly near it
    const camBefore = await page.evaluate(() => WaffleGerberDiff.current().viewB.camera());
    await page.locator(".gd-root .dv-list .ui-row").first().click();
    await page.waitForTimeout(250);
    const camAfter = await page.evaluate(() => ({
      a: WaffleGerberDiff.current().viewA.camera(),
      b: WaffleGerberDiff.current().viewB.camera()
    }));
    assert.notDeepEqual(camAfter.b.cx, camBefore.cx, "clicking cluster flies camera to discrepancy");
    assert.ok(Math.abs(camAfter.a.cx - camAfter.b.cx) < 1e-6 && Math.abs(camAfter.a.cy - camAfter.b.cy) < 1e-6, "viewA and viewB cameras remain synchronized");

    // 6. Outputs of the open board that cannot be read: the others show, and the message names what is missing. A load that
    // is stopped says nothing.
    await page.evaluate(() => WaffleGerberDiff.close());
    const board = await page.evaluate(async () => {
      const jobs = globalThis.WaffleGerberJobs, common = globalThis.WaffleNavCommon, host = WaffleNavHost, doc = host.doc(), project = host.project(), seen = {}, said = [];
      const names = WaffleFabOutputs.build(project, doc).files.map(f => f.name).filter(n => WaffleGerberParser.isCamFilename(n)), overlay = WaffleGerberOverlay.state();
      let lost = [], told = "";
      globalThis.WaffleNavCommon = {...common, toast: text => said.push(text)};
      globalThis.WaffleGerberJobs = {...jobs, read: async (item, more) => { if (lost.includes(item.name)) throw Error("The Gerber reader stopped."); return jobs.read(item, more); }};
      const press = (root, text) => [...document.querySelectorAll(root + " button")].find(b => b.textContent.trim() === text).click();
      const until = async test => { for (let k = 0; k < 200 && !test(); k++) await new Promise(give => setTimeout(give, 25)); await new Promise(give => setTimeout(give, 50)); told = document.getElementById("status").textContent; return said.splice(0); };
      const last = {name: "Job.GTL", data: WaffleFabOutputs.build(project, doc).files.find(f => /\.GTL$/i.test(f.name)).content};
      try {
        lost = [names[0]];
        WaffleGerberOverlay.openPanel(); overlay.layers = []; press(".go-panel", "Load PCB");
        seen.overlay = [await until(() => said.length && overlay.layers.length), names.length - overlay.layers.length];
        const diff = await WaffleGerberDiff.open({vsPcb: false}); press(".gd-root", "A = Open PCB");
        seen.diff = [await until(() => said.length && diff.state().beforeEntries.length), names.length - diff.state().beforeEntries.length];
        lost = names;
        overlay.layers = []; overlay.active = false; host.act("gerber-overlay"); seen.command = [await until(() => said.length), overlay.layers.length, told];
        // Release, "Diff vs PCB…": its own files show, beside nothing that an earlier comparison left.
        await WaffleGerberDiff.open({afterFiles: [last], afterLabel: "Job", vsPcb: true, project, doc});
        const {beforeEntries, beforeLabel, afterEntries, afterLabel, pairs} = diff.state(); seen.release = [await until(() => said.length), beforeEntries.length, beforeLabel, afterEntries.map(e => e.name), afterLabel, pairs.length];
        // The same for the next output of that name when its own files are the ones that cannot be read.
        lost = [last.name];
        await WaffleGerberDiff.open({afterFiles: [last], afterLabel: "Job", vsPcb: true, project, doc});
        seen.next = [await until(() => said.length), diff.state().beforeEntries.length === names.length, diff.state().afterEntries.length, diff.state().afterLabel];
        lost = names;
        // Every load of the board, of a file list and by Clear, stopped by the next one or by another project.
        const asked = [], list = [new File([last.data], "Picked.GTL")], viewer = await WaffleGerberViewer.open({project, doc, files: [WaffleGerberParser.parseFile("Shown.GTL", last.data)]}), live = async () => { await new Promise(give => setTimeout(give, 60)); return [...new Set(asked.filter(a => !a.signal?.aborted).map(a => a.of))]; };
        let of = "";
        globalThis.WaffleGerberJobs = {...jobs, read: ({name, again}, {signal} = {}) => new Promise((resolve, reject) => { asked.push({of, name, signal, again, give: () => resolve(WaffleGerberParser.parseFile(name, last.data))}); signal?.addEventListener("abort", () => reject(Error("The Gerber reader was cancelled."))); })};
        const drop = () => { const data = new DataTransfer(); data.items.add(list[0]); document.querySelector(".gv-root canvas").dispatchEvent(new DragEvent("drop", {bubbles: true, cancelable: true, dataTransfer: data})); };
        const loads = []; seen.live = [];
        for (const [name, load] of [["viewer 1", () => viewer.loadFromPCB()], ["viewer 2", () => viewer.loadFromPCB()], ["dropped", drop], ["Clear", () => press(".gv-root", "Clear")], ["dropped again", drop], ["viewer 3", () => viewer.loadFromPCB()], ["overlay", () => WaffleGerberOverlay.loadFromPCB()], ["diff", () => diff.loadPcbAs("before")], ["diff 2", () => diff.loadPcbAs("before")]]) {
          of = name; loads.push(load()); seen.live.push(await live());
        }
        seen.again = await asked.find(a => a.of === "dropped").again().then(bytes => new TextDecoder().decode(bytes) === last.data);
        // An edit of the board while side A is made of it: side B is not read, for it would stand beside an older A.
        of = "release"; loads.push(WaffleGerberDiff.open({afterFiles: [{...last, name: "Later.GTL"}], vsPcb: true, project, doc})); await live();
        host.edit(() => { doc.name += " 2"; }, "Rename document", [{doc, items: [], fields: ["name"]}], {documents: [doc.id]});
        const sideA = asked.filter(a => a.of === of); for (const a of sideA) a.give();
        await live(); seen.edited = [sideA.length === names.length, asked.some(a => a.name === "Later.GTL")];
        await host.replaceProject(WaffleParts.example(), {force: true, dirty: false}); seen.replaced = await live();
        await Promise.race([Promise.all(loads), new Promise(give => setTimeout(give, 2000))]); seen.stopped = said.splice(0);
      } finally { globalThis.WaffleGerberJobs = jobs; globalThis.WaffleNavCommon = common; }
      return {seen, names};
    });
    const unread = "Couldn’t parse " + board.names[0] + ": The Gerber reader stopped.", all = "Couldn’t parse " + board.names.slice(0, 3).join(", ") + " +" + (board.names.length - 3) + ": The Gerber reader stopped.";
    assert.deepEqual(board.seen, {overlay: [[unread], 1], diff: [[unread], 1], command: [[all], 0, all], release: [[all], 0, "Baseline (A)", ["Job.GTL"], "Job", 1],
      next: [["Couldn’t parse Job.GTL: The Gerber reader stopped."], true, 0, "Target (B)"],
      live: [["viewer 1"], ["viewer 2"], ["dropped"], [], ["dropped again"], ["viewer 3"], ["viewer 3", "overlay"], ["viewer 3", "overlay", "diff"], ["viewer 3", "overlay", "diff 2"]], again: true, edited: [true, false], replaced: [], stopped: []});

    // 7. Lifecycle check: replacing project resets active PCB Overlay cleanly
    await page.evaluate(async () => {
      const pcb = WaffleNavHost.project().documents.find(d => d.kind === "pcb"); WaffleNavHost.selectDocument(pcb.id);
      await WaffleGerberOverlay.open({fromPcb: true});
      const p2 = WaffleParts.example();
      await WaffleNavHost.replaceProject(p2, {force: true, dirty: false});
    });
    await page.waitForFunction(() => WaffleGerberOverlay.state().active === false);
    assert.equal(await page.evaluate(() => WaffleGerberOverlay.state().layers.length), 0, "replacing project resets Gerber overlay layers");

    assert.deepEqual(errors, [], "zero pageerrors across Viewer, Overlay, Release, and Visual Diff");
    console.log("PASS browser-gerber-tools: lazy startup, Viewer (GPU+2D/ZIP/LPC/X2/Measure), PCB Overlay (GPU+2D/nudge/Auto-Align/XOR), Release Inspect, Diff (GPU 5 modes/Hausdorff/cluster fly)");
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
