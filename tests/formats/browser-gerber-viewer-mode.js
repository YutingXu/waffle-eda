"use strict";

// Real Chrome verification of standalone Gerber Viewer Mode (no open project):
//  - Start page entry point ("Gerber Viewer") opens full-viewport standalone viewer without creating a project
//  - Drag-and-drop of individual Gerber + Excellon .txt files onto Start page opens directly in Gerber Viewer Mode
//  - Drag-and-drop / File Open of a fabrication .zip archive opens directly in Gerber Viewer Mode (ignores README.txt)
//  - Layer auto-classification, visibility, color, mirror/flip (Top/Bottom), negative polarity (GPU + 2D),
//    mm/mil unit toggle, hover & click aperture/X2 inspector, point-to-point measurement, zoom-to-fit,
//    standalone Gerber-vs-Gerber diff (without a project), light/dark theme, and clean return to Start page.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const ROOT = path.resolve(__dirname, "../..");
const APP_URL = pathToFileURL(path.join(ROOT, "app", "index.html")).href;

const TOP_CU = [
  "%TF.FileFunction,Copper,L1,Top*%",
  "%TF.FilePolarity,Positive*%",
  "%FSLAX36Y36*%",
  "%MOMM*%",
  "%LPD*%",
  "%ADD10C,1.6000*%",
  "%TA.AperFunction,SMDPad,CuDef*%",
  "%TO.N,VCC_STANDALONE*%",
  "%TO.C,U10*%",
  "%TO.P,U10,1*%",
  "D10*",
  "X5000000Y5000000D03*",
  "%TD*%",
  "X15000000Y5000000D03*",
  "M02*"
].join("\n");

const TOP_CU_REV2 = TOP_CU.replace("M02*", "D10*\nX10000000Y12000000D03*\nM02*");

const TOP_MASK = [
  "%TF.FileFunction,Soldermask,Top*%",
  "%TF.FilePolarity,Negative*%",
  "%FSLAX36Y36*%",
  "%MOMM*%",
  "%LPD*%",
  "%ADD10C,2.4000*%",
  "D10*",
  "X5000000Y5000000D03*",
  "M02*"
].join("\n");

const BOT_CU = [
  "%TF.FileFunction,Copper,L2,Bot*%",
  "%TF.FilePolarity,Positive*%",
  "%FSLAX36Y36*%",
  "%MOMM*%",
  "%LPD*%",
  "%ADD10C,1.2000*%",
  "D10*",
  "X15000000Y10000000D03*",
  "M02*"
].join("\n");

const INNER_CU = [
  "%FSLAX36Y36*%",
  "%MOMM*%",
  "%LPD*%",
  "%ADD10C,0.5000*%",
  "D10*",
  "X10000000Y7500000D03*",
  "M02*"
].join("\n");

const OUTLINE = [
  "%TF.FileFunction,Profile,NP*%",
  "%FSLAX36Y36*%",
  "%MOMM*%",
  "%LPD*%",
  "%ADD10C,0.2000*%",
  "D10*",
  "X0Y0D02*",
  "X20000000Y0D01*",
  "X20000000Y15000000D01*",
  "X0Y15000000D01*",
  "X0Y0D01*",
  "M02*"
].join("\n");

const DRILL_TXT = [
  "M48",
  "METRIC,TZ",
  "T01C0.800",
  "%",
  "T01",
  "X005000Y005000",
  "M30"
].join("\n");

module.exports = async function gerberViewerMode(browser) {
  const page = await browser.newPage({viewport: {width: 1400, height: 920}, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(10000);

  try {
    await page.goto(APP_URL);
    await page.locator("dialog.sp-dialog[open]").waitFor();

    // 1. Verify lazy startup: no Gerber modules loaded on Start page
    const startup = await page.evaluate(() => ({
      isStarter: WaffleNavHost.isStarter(),
      parser: !!globalThis.WaffleGerberParser,
      viewer: !!globalThis.WaffleGerberViewer,
      diff: !!globalThis.WaffleGerberDiff
    }));
    assert.deepEqual(startup, {isStarter: true, parser: false, viewer: false, diff: false}, "Gerber modules stay lazy on Start page");

    // 2. Entry point 1: Start page "Gerber Viewer" button opens standalone mode without a project
    await page.locator('dialog.sp-dialog[open] [data-start-action="gerber-viewer"]').click();
    await page.locator(".gv-root").waitFor();
    await page.waitForFunction(() => !document.querySelector("dialog.sp-dialog[open]"));

    const standaloneState = await page.evaluate(() => ({
      bodyMode: document.body.classList.contains("gerber-viewer-mode"),
      isStarter: WaffleNavHost.isStarter(),
      standalone: WaffleGerberViewer.current()?.state()?.standalone,
      canvasFocused: document.activeElement === WaffleGerberViewer.current()?.canvas,
      primaryCount: document.querySelectorAll('.gv-root button[data-variant="primary"]:not([hidden])').length,
      navHidden: getComputedStyle(document.getElementById("navigator")).display === "none",
      propsHidden: getComputedStyle(document.getElementById("properties")).display === "none",
      coordsHidden: getComputedStyle(document.getElementById("coords")).display === "none",
      problemsHidden: getComputedStyle(document.getElementById("status-problems")).display === "none",
      loadPcbHidden: [...document.querySelectorAll(".gv-head button")].find(b => b.textContent === "Load Open PCB")?.hidden,
      overlayHidden: [...document.querySelectorAll(".gv-head button")].find(b => b.textContent === "Overlay on PCB")?.hidden,
      exitVisible: [...document.querySelectorAll(".gv-head button")].find(b => b.textContent === "Close Viewer")?.hidden === false
    }));
    assert.deepEqual(standaloneState, {
      bodyMode: true,
      isStarter: true,
      standalone: true,
      canvasFocused: true,
      primaryCount: 1,
      navHidden: true,
      propsHidden: true,
      coordsHidden: true,
      problemsHidden: true,
      loadPcbHidden: true,
      overlayHidden: true,
      exitVisible: true
    }, "standalone Gerber Viewer Mode focuses canvas, keeps one primary CTA, and hides project sidebars/statusbar/PCB-only actions");

    // Hiding standalone viewer removes gerber-viewer-mode; showing restores it
    await page.evaluate(() => WaffleDocViews.hide("gerber-viewer"));
    assert.equal(await page.evaluate(() => document.body.classList.contains("gerber-viewer-mode")), false, "hiding standalone viewer clears gerber-viewer-mode");
    await page.evaluate(() => WaffleDocViews.show("gerber-viewer"));
    assert.equal(await page.evaluate(() => document.body.classList.contains("gerber-viewer-mode")), true, "re-showing standalone viewer restores gerber-viewer-mode");

    // Closing standalone viewer returns cleanly to Start page
    await page.locator(".gv-head").getByRole("button", {name: "Close Viewer"}).click();
    await page.locator("dialog.sp-dialog[open]").waitFor();
    assert.equal(await page.evaluate(() => document.body.classList.contains("gerber-viewer-mode")), false, "closing viewer removes gerber-viewer-mode");

    // 3. Entry point 2: Drag-and-drop individual Gerber + Excellon .txt files directly onto Start page
    await page.evaluate(([topCu, topMask, botCu, innerCu, outline, drillTxt]) => {
      const dt = new DataTransfer();
      dt.items.add(new File([topCu], "Board.GTL"));
      dt.items.add(new File([topMask], "Board.GTS"));
      dt.items.add(new File([botCu], "Board.GBL"));
      dt.items.add(new File([innerCu], "Board.G1"));
      dt.items.add(new File([outline], "Board.GM1"));
      dt.items.add(new File([drillTxt], "custom_holes.txt"));
      const dlg = document.querySelector("dialog.sp-dialog[open]");
      dlg.dispatchEvent(new DragEvent("drop", {bubbles: true, cancelable: true, dataTransfer: dt}));
    }, [TOP_CU, TOP_MASK, BOT_CU, INNER_CU, OUTLINE, DRILL_TXT]);

    await page.locator(".gv-root").waitFor();
    await page.waitForFunction(() => (globalThis.WaffleGerberViewer?.current?.()?.layers?.() || []).length === 6);
    await page.waitForFunction(() => !document.querySelector("dialog.sp-dialog[open]"));

    const loadedSummary = await page.evaluate(() => ({
      isStarter: WaffleNavHost.isStarter(),
      bodyMode: document.body.classList.contains("gerber-viewer-mode"),
      layers: WaffleGerberViewer.current().layers().map(l => ({
        name: l.name,
        role: WaffleGerberViewer.roleLabel(l.entry),
        negative: l.negative
      }))
    }));
    assert.equal(loadedSummary.isStarter, true, "dropping Gerbers on Start page does not create a project");
    assert.equal(loadedSummary.bodyMode, true, "dropping Gerbers enters gerber-viewer-mode");
    const byName = new Map(loadedSummary.layers.map(l => [l.name, l]));
    assert.equal(byName.get("Board.GTL").role, "Top Copper");
    assert.equal(byName.get("Board.GTS").role, "Top Solder Mask");
    assert.equal(byName.get("Board.GTS").negative, true, "solder mask defaults to Negative polarity");
    assert.equal(byName.get("Board.GBL").role, "Bottom Copper");
    assert.equal(byName.get("Board.G1").role, "Inner Copper 1");
    assert.equal(byName.get("Board.GM1").role, "Board Outline");
    assert.equal(byName.get("custom_holes.txt").role, "Plated Drill");

    // 4. Negative polarity rendering check (isolate Board.GTS and verify opening vs mask film in both current renderer and 2D)
    const sampleMask = () => page.evaluate(() => {
      const v = WaffleGerberViewer.current();
      const maskLayer = v.layers().find(l => l.name === "Board.GTS");
      for (const l of v.layers()) v.setLayerVisible(l.id, l.id === maskLayer.id);
      const c = v.composite(), ctx = c.getContext("2d");
      const dpr = window.devicePixelRatio || 1;
      const px = (wx, wy) => {
        const [sx, sy] = v.view.worldToScreen([wx, wy]);
        return [...ctx.getImageData(Math.round(sx * dpr), Math.round(sy * dpr), 1, 1).data].slice(0, 3);
      };
      const bg = [...ctx.getImageData(2, 2, 1, 1).data].slice(0, 3);
      return {renderer: v.renderer(), bg, opening: px(5, 5), film: px(12, 10), maskId: maskLayer.id};
    });
    const negMask = await sampleMask();
    assert.deepEqual(negMask.opening, negMask.bg, `${negMask.renderer}: negative solder mask opening stays clear`);
    assert.notDeepEqual(negMask.film, negMask.bg, `${negMask.renderer}: negative solder mask film paints board area`);

    // Flip polarity to Positive and confirm inversion!
    await page.evaluate(id => WaffleGerberViewer.current().setLayerPolarity(id, false), negMask.maskId);
    const posMask = await sampleMask();
    assert.notDeepEqual(posMask.opening, posMask.bg, `${posMask.renderer}: positive solder mask paints pad feature`);
    assert.deepEqual(posMask.film, posMask.bg, `${posMask.renderer}: positive solder mask leaves field clear`);

    // Also verify 2D fallback parity for negative polarity
    await page.evaluate(id => {
      WaffleCanvasGPU.enable(false);
      WaffleGerberViewer.current().setLayerPolarity(id, true);
    }, negMask.maskId);
    const negMask2d = await sampleMask();
    assert.equal(negMask2d.renderer, "2d");
    assert.deepEqual(negMask2d.opening, negMask2d.bg, "2D negative solder mask opening stays clear");
    assert.notDeepEqual(negMask2d.film, negMask2d.bg, "2D negative solder mask film paints board area");
    await page.evaluate(() => {
      WaffleCanvasGPU.enable(null);
      for (const l of WaffleGerberViewer.current().layers()) WaffleGerberViewer.current().setLayerVisible(l.id, true);
    });

    // 5. Layer visibility toggle & color swatch update via UI
    const topRow = page.locator(".gv-layer-list .ui-row").filter({hasText: "Board.GTL"});
    await topRow.locator('input[type="checkbox"]').click();
    assert.equal(await page.evaluate(() => WaffleGerberViewer.current().layers().find(l => l.name === "Board.GTL").visible), false);
    await topRow.locator('input[type="checkbox"]').click();
    assert.equal(await page.evaluate(() => WaffleGerberViewer.current().layers().find(l => l.name === "Board.GTL").visible), true);

    // 6. Mirror / Flip view (Top -> Bottom -> Top)
    const xBeforeFlip = await page.evaluate(() => WaffleGerberViewer.current().view.worldToScreen([5, 5])[0]);
    await page.locator(".gv-head").getByRole("radio", {name: "Bottom", exact: true}).click();
    const flipCheck = await page.evaluate(() => ({
      flipped: WaffleGerberViewer.current().view.flipped(),
      xAfter: WaffleGerberViewer.current().view.worldToScreen([5, 5])[0],
      coords: document.querySelector(".gv-coords").textContent
    }));
    assert.equal(flipCheck.flipped, true, "Bottom button mirrors view");
    assert.ok(flipCheck.xAfter > xBeforeFlip, "pad on left half of board moves right when mirrored");
    assert.match(flipCheck.coords, /Bottom/, "HUD indicates Bottom view");
    await page.locator(".gv-head").getByRole("radio", {name: "Top", exact: true}).click();
    assert.equal(await page.evaluate(() => WaffleGerberViewer.current().view.flipped()), false);

    // 7. Hover & Click aperture/X2 feature inspection (select Board.GTL so copper flash is top priority)
    await topRow.click();
    const padScreen = await page.evaluate(() => {
      const v = WaffleGerberViewer.current();
      const r = v.canvas.getBoundingClientRect();
      const [sx, sy] = v.view.worldToScreen([5, 5]);
      return [r.left + sx, r.top + sy];
    });
    await page.mouse.move(padScreen[0], padScreen[1]);
    await page.waitForFunction(() => !document.querySelector(".gv-hover-readout")?.hidden);
    const hoverText = await page.locator(".gv-hover-readout").textContent();
    assert.match(hoverText, /VCC_STANDALONE|Flash|D10/, "hovering pad displays live feature readout");

    await page.mouse.click(padScreen[0], padScreen[1]);
    await page.waitForFunction(() => document.querySelector(".gv-side-foot")?.textContent?.includes("VCC_STANDALONE"));
    const inspMm = await page.locator(".gv-side-foot").textContent();
    assert.match(inspMm, /VCC_STANDALONE/);
    assert.match(inspMm, /U10/);
    assert.match(inspMm, /mm/);

    // 8. Point-to-point distance measurement (locked on 2nd click) & mm/mil unit toggle
    await page.locator(".gv-head").getByRole("button", {name: /Measure/i}).click();
    const mPts = await page.evaluate(() => {
      const v = WaffleGerberViewer.current();
      const r = v.canvas.getBoundingClientRect();
      const p1 = v.view.worldToScreen([0, 0]);
      const p2 = v.view.worldToScreen([3, 4]);
      const p3 = v.view.worldToScreen([10, 10]);
      return [[r.left + p1[0], r.top + p1[1]], [r.left + p2[0], r.top + p2[1]], [r.left + p3[0], r.top + p3[1]]];
    });
    await page.mouse.click(mPts[0][0], mPts[0][1]);
    await page.mouse.move(mPts[1][0], mPts[1][1]);
    await page.mouse.click(mPts[1][0], mPts[1][1]);
    const measMm = await page.locator(".gv-measure-readout").textContent();
    assert.match(measMm, /Dist 5\.0\d\d mm/, "2nd click locks real 5.000 mm distance instead of resetting to 0");
    await page.mouse.move(mPts[2][0], mPts[2][1]);
    const measMmAfterMove = await page.locator(".gv-measure-readout").textContent();
    assert.equal(measMmAfterMove, measMm, "moving pointer after 2nd click preserves locked measurement");

    // Switch units to mil
    await page.locator(".gv-head").getByRole("radio", {name: "mil", exact: true}).click();
    const measMil = await page.locator(".gv-measure-readout").textContent();
    assert.match(measMil, /Dist 19[67]\.\d mil/, "switching to mil updates measure HUD to ~196.9 mil");
    const inspMil = await page.locator(".gv-side-foot").textContent();
    assert.match(inspMil, /mil/, "switching to mil updates inspector values");
    await page.locator(".gv-head").getByRole("radio", {name: "mm", exact: true}).click();

    // 8b. Keyboard isolation & modifier guard + listbox keyboard navigation
    const keyCheck = await page.evaluate(() => {
      const v = WaffleGerberViewer.current();
      v.canvas.focus();
      const toolBefore = WaffleNavHost.tool();
      // Modifier chords must not trigger viewer's single-key shortcuts
      v.canvas.dispatchEvent(new KeyboardEvent("keydown", {key: "v", altKey: true, bubbles: true, cancelable: true}));
      const flippedAfterAltV = v.view.flipped();
      // Background PCB/schematic tool keys must not fire while viewer is active
      v.canvas.dispatchEvent(new KeyboardEvent("keydown", {key: "w", bubbles: true, cancelable: true}));
      const toolAfterW = WaffleNavHost.tool();
      // Listbox roving tabindex + ArrowDown + Enter selects next layer & preserves focus
      const firstRow = document.querySelector(".gv-layer-list .ui-row[tabindex='0']");
      firstRow.focus();
      firstRow.dispatchEvent(new KeyboardEvent("keydown", {key: "ArrowDown", bubbles: true, cancelable: true}));
      const secondRow = document.activeElement;
      const secondId = secondRow?.dataset?.rowId;
      secondRow.dispatchEvent(new KeyboardEvent("keydown", {key: "Enter", bubbles: true, cancelable: true}));
      const afterSelectFocus = document.activeElement?.dataset?.rowId;
      return {
        flippedAfterAltV,
        toolUnchanged: toolBefore === toolAfterW,
        movedFocus: secondRow !== firstRow && !!secondId,
        preservedFocus: afterSelectFocus === secondId && v.state().selectedId === secondId
      };
    });
    assert.deepEqual(keyCheck, {
      flippedAfterAltV: false,
      toolUnchanged: true,
      movedFocus: true,
      preservedFocus: true
    }, "keyboard modifiers ignored, background editor tools isolated, and listbox roving keyboard navigation preserves focus");

    // 8c. Stage drop filters non-CAM companions (README.txt, BOM.csv, fab_spec.txt) & handles empty/corrupt ZIP errors cleanly
    await page.evaluate(async ([topCu]) => {
      await WaffleLazy.need("WaffleZip");
      const stage = document.querySelector(".gv-stage");
      const dtBadZip = new DataTransfer();
      dtBadZip.items.add(new File([new Uint8Array([1, 2, 3, 4])], "corrupt.zip", {type: "application/zip"}));
      stage.dispatchEvent(new DragEvent("drop", {bubbles: true, cancelable: true, dataTransfer: dtBadZip}));
      await new Promise(r => setTimeout(r, 60));

      const emptyZip = WaffleZip.create([{name: "notes.txt", data: "METRIC UNITS\nT1,GND,C1\n"}]);
      const dtEmptyZip = new DataTransfer();
      dtEmptyZip.items.add(new File([emptyZip], "empty_cam.zip", {type: "application/zip"}));
      stage.dispatchEvent(new DragEvent("drop", {bubbles: true, cancelable: true, dataTransfer: dtEmptyZip}));
      await new Promise(r => setTimeout(r, 60));
    }, [TOP_CU]);
    assert.equal(await page.evaluate(() => WaffleGerberViewer.current().layers().length), 6, "empty/corrupt ZIP drops leave existing layers intact without crashing");

    // 8d. WebGL2 vs Canvas2D negative polarity parity when bounds == null and when geometry extends past bounds
    const negParity = await page.evaluate(() => {
      const host = document.createElement("div");
      host.style.cssText = "position:fixed;left:-1000px;top:0;width:120px;height:120px";
      const cv = document.createElement("canvas");
      cv.width = 120; cv.height = 120;
      host.append(cv);
      document.body.append(host);
      try {
        const shapes = [{k: "circle", x: 0, y: 0, r: 2, dark: true}, {k: "circle", x: 10, y: 0, r: 2, dark: true}];
        const cam = {cx: 0, cy: 0, scale: 5, dpr: 1, flipped: false};
        const view = WaffleGerberParser.createCamView(cv);
        view.restoreCamera(cam);
        const mat = view.matrix(1);
        const off = document.createElement("canvas");
        off.width = 120; off.height = 120;
        const octx = off.getContext("2d");
        // Bounded negative: bounds [-4, -4, 4, 4]; circle at (10, 0) is OUTSIDE bounds -> must be cleared to 0!
        WaffleGerberParser.paintLayerBuffer(octx, 120, 120, mat, shapes, {color: "#ffffff", negative: true, bounds: [-4, -4, 4, 4]});
        const px2d = (wx, wy) => {
          const [sx, sy] = view.worldToScreen([wx, wy]);
          return octx.getImageData(Math.round(sx), Math.round(sy), 1, 1).data[3];
        };
        const res = {
          c2dOpening: px2d(0, 0),
          c2dField: px2d(3, 3),
          c2dOutsideCircle: px2d(10, 0)
        };
        const surf = WaffleCanvasGPU.createCamSurface(cv);
        const okBounded = surf.render([{visible: true, shapes, color: "#ffffff", opacity: 1, negative: true, bounds: [-4, -4, 4, 4]}], cam, {bg: "#000000"});
        if (okBounded) {
          const comp = surf.composite(), gctx = comp.getContext("2d");
          const pxGpu = (wx, wy) => {
            const [sx, sy] = view.worldToScreen([wx, wy]);
            return gctx.getImageData(Math.round(sx), Math.round(sy), 1, 1).data[0];
          };
          res.gpuBounded = {opening: pxGpu(0, 0), field: pxGpu(3, 3), outsideCircle: pxGpu(10, 0)};
          const okFull = surf.render([{visible: true, shapes, color: "#ffffff", opacity: 1, negative: true, bounds: null}], cam, {bg: "#000000"});
          if (okFull) {
            const comp2 = surf.composite(), gctx2 = comp2.getContext("2d");
            const pxGpu2 = (wx, wy) => {
              const [sx, sy] = view.worldToScreen([wx, wy]);
              return gctx2.getImageData(Math.round(sx), Math.round(sy), 1, 1).data[0];
            };
            res.gpuFull = {opening: pxGpu2(0, 0), corner: pxGpu2(-10, -10)};
          }
        }
        surf.dispose();
        return res;
      } finally {
        host.remove();
      }
    });
    assert.equal(negParity.c2dOpening, 0);
    assert.equal(negParity.c2dField, 255);
    assert.equal(negParity.c2dOutsideCircle, 0);
    if (negParity.gpuBounded) {
      assert.equal(negParity.gpuBounded.opening, 0, "GPU bounded negative opening stays 0");
      assert.ok(negParity.gpuBounded.field > 200, "GPU bounded negative field painted");
      assert.equal(negParity.gpuBounded.outsideCircle, 0, "GPU bounded negative clears shapes outside bounds");
    }
    if (negParity.gpuFull) {
      assert.equal(negParity.gpuFull.opening, 0, "GPU unbounded negative opening stays 0");
      assert.ok(negParity.gpuFull.corner > 200, "GPU unbounded negative inverts full viewport");
    }

    // 9. Gerber-vs-Gerber diff WITHOUT an open project
    await page.locator(".gv-head").getByRole("button", {name: "Visual Diff…"}).click();
    await page.locator(".gd-root").waitFor();
    const diffStandalone = await page.evaluate(() => ({
      standalone: WaffleGerberDiff.current()?.state()?.standalone,
      isStarter: WaffleNavHost.isStarter(),
      pcbBtnHidden: [...document.querySelectorAll(".gd-root button")].find(b => b.textContent === "A = Open PCB")?.hidden,
      beforeCount: WaffleGerberDiff.current()?.state()?.beforeEntries?.length || 0
    }));
    assert.deepEqual(diffStandalone, {standalone: true, isStarter: true, pcbBtnHidden: true, beforeCount: 6}, "standalone Gerber Diff pre-loads Revision A without PCB");

    // Load Revision B (with an added pad) into Target B and select Top Copper pair
    await page.evaluate(async ([topRev2, botCu]) => {
      await WaffleGerberDiff.current().loadFilesFor("after", [
        {name: "Board.GTL", data: topRev2},
        {name: "Board.GBL", data: botCu}
      ], "Rev B");
    }, [TOP_CU_REV2, BOT_CU]);
    await page.locator(".gd-root .dv-docs .ui-row").filter({hasText: "Board.GTL"}).click();
    await page.waitForFunction(() => {
      const p = WaffleGerberDiff.current()?.state()?.pairs?.find(x => x.aName === "Board.GTL");
      return !!(p && p.result && !p.computing);
    }, null, {timeout: 8000});
    const diffMetrics = await page.locator(".gd-metrics").textContent();
    assert.match(diffMetrics, /Hausdorff maxDev/, "standalone Gerber-vs-Gerber diff computes Hausdorff maxDev");
    assert.match(diffMetrics, /XOR area/, "standalone Gerber-vs-Gerber diff computes XOR area");

    // 9b. pair.error renders visibly in both pair list badge ("Error" / danger) and sidebar ("Compare failed" + error row)
    const errState = await page.evaluate(async () => {
      const diff = WaffleGerberDiff.current();
      const pair = diff.state().pairs.find(x => x.aName === "Board.GBL");
      pair.result = null;
      pair.error = null;
      const jobs = globalThis.WaffleGerberJobs;
      globalThis.WaffleGerberJobs = { ...jobs, compare: () => Promise.reject(new Error("Simulated diff worker failure")) };
      try {
        await diff.selectPair(pair.id);
      } finally {
        globalThis.WaffleGerberJobs = jobs;
      }
      const row = [...document.querySelectorAll(".gd-root .dv-docs .ui-row")].find(r => r.textContent.includes("Board.GBL"));
      const rowBadge = row?.querySelector(".ui-badge");
      const statusBadge = document.querySelector(".gd-root .dv-summary .ui-badge");
      return {
        pairError: pair.error,
        rowBadgeText: rowBadge?.textContent?.trim(),
        rowBadgeTone: rowBadge?.dataset?.tone,
        statusText: statusBadge?.textContent?.trim(),
        statusTone: statusBadge?.dataset?.tone,
        metricsText: document.querySelector(".gd-metrics")?.textContent || "",
        clustersText: document.querySelector(".gd-root .dv-side .dv-list")?.textContent || ""
      };
    });
    assert.equal(errState.pairError, "Simulated diff worker failure", "computePair captures error message on pair.error");
    assert.equal(errState.rowBadgeText, "Error", "pair list row badge displays Error");
    assert.equal(errState.rowBadgeTone, "danger", "pair list row badge uses danger tone");
    assert.equal(errState.statusText, "Compare failed", "sidebar status badge displays Compare failed");
    assert.equal(errState.statusTone, "danger", "sidebar status badge uses danger tone");
    assert.match(errState.metricsText, /Error.*Simulated diff worker failure/, "sidebar renders Error propRow with message");
    assert.doesNotMatch(errState.clustersText, /No geometric discrepancies detected/, "failed pair does not falsely claim zero discrepancies");

    // Close Viewer while Diff is open -> symmetrically shows Diff and keeps gerber-viewer-mode
    await page.evaluate(() => WaffleDocViews.show("gerber-viewer"));
    await page.locator(".gv-head").getByRole("button", {name: "Close Viewer"}).click();
    await page.waitForFunction(() => WaffleDocViews.isShown("gerber-diff"));
    assert.equal(await page.evaluate(() => document.body.classList.contains("gerber-viewer-mode")), true, "closing viewer while standalone diff is open shows diff and preserves gerber-viewer-mode");

    // Close Diff -> returns cleanly to Start page
    await page.locator(".gd-root .dv-actions").getByRole("button", {name: "Close", exact: true}).click();
    await page.locator("dialog.sp-dialog[open]").waitFor();

    // 10. Entry point 3: Fabrication ZIP archive opened/dropped with NO project open
    await page.evaluate(async ([topCu, topMask, botCu, outline, drillTxt]) => {
      await WaffleLazy.need("WaffleZip");
      const zipBytes = WaffleZip.create([
        {name: "rev1/Board.GTL", data: topCu},
        {name: "rev1/Board.GTS", data: topMask},
        {name: "rev1/Board.GBL", data: botCu},
        {name: "rev1/Board.GM1", data: outline},
        {name: "rev1/board_drill.txt", data: drillTxt},
        {name: "rev1/README.txt", data: "Fabrication instructions\n"}
      ]);
      const dt = new DataTransfer();
      dt.items.add(new File([zipBytes], "Board_Rev1_Fab.zip", {type: "application/zip"}));
      const dlg = document.querySelector("dialog.sp-dialog[open]");
      dlg.dispatchEvent(new DragEvent("drop", {bubbles: true, cancelable: true, dataTransfer: dt}));
    }, [TOP_CU, TOP_MASK, BOT_CU, OUTLINE, DRILL_TXT]);

    await page.locator(".gv-root").waitFor();
    await page.waitForFunction(() => (globalThis.WaffleGerberViewer?.current?.()?.layers?.() || []).length === 5);
    await page.waitForFunction(() => !document.querySelector("dialog.sp-dialog[open]"));
    const zipNames = await page.evaluate(() => WaffleGerberViewer.current().layers().map(l => l.name).sort());
    assert.deepEqual(zipNames, ["Board.GBL", "Board.GM1", "Board.GTL", "Board.GTS", "board_drill.txt"], "fabrication ZIP extracts all CAM layers and skips README.txt");
    assert.equal(await page.evaluate(() => WaffleNavHost.isStarter()), true, "opening fabrication ZIP keeps no-project standalone mode");

    // 11. Light theme smoke check & clean exit
    await page.evaluate(() => document.documentElement.setAttribute("data-theme", "light"));
    await page.waitForTimeout(80);
    await page.locator(".gv-head").getByRole("button", {name: "Close Viewer"}).click();
    await page.locator("dialog.sp-dialog[open]").waitFor();

    // 12. What takes a load's place, or closes its view, ends the reads and comparisons of that load and no others.
    const reach = await page.evaluate(async data => {
      await WaffleLazy.need(["WaffleGerberViewer", "WaffleGerberDiff", "WaffleGerberOverlay"]);
      const jobs = globalThis.WaffleGerberJobs, asked = [], seen = {}, entry = name => WaffleGerberParser.parseFile(name, data), file = name => [{name, data}];
      const wait = (what, signal) => new Promise((resolve, reject) => { asked.push({what, signal}); signal.addEventListener("abort", () => reject(Error("cancelled"))); });
      const live = async () => { await new Promise(give => setTimeout(give, 0)); return asked.filter(a => !a.signal.aborted).map(a => a.what); };
      let opened = null;
      globalThis.WaffleGerberJobs = {read: ({name, again}, {signal}) => { if (name === "opened.gtl") opened = again; return wait(name, signal); }, compare: (a, b, o, {signal}) => wait(a.name + " with " + b.name, signal)};
      try {
        void WaffleNavHost.openFiles([new File([data], "opened.gtl")]);
        for (let k = 0; k < 200 && !asked.length; k++) await live();
        seen.opened = [await live(), new TextDecoder().decode(await opened()) === data];
        const viewer = await WaffleGerberViewer.open({standalone: true}), overlay = WaffleGerberOverlay;
        const done = [viewer.loadFiles(file("v1.gtl")), viewer.loadFiles(file("v2.gtl")), overlay.loadRawFiles(file("o1.gtl")), overlay.loadRawFiles(file("o2.gtl"))];
        seen.replaced = await live();
        const diff = await WaffleGerberDiff.open({standalone: true, vsPcb: false});
        done.push(diff.loadFilesFor("before", file("a1.gtl")), diff.loadFilesFor("after", file("b1.gtl")), diff.loadFilesFor("before", file("a2.gtl")));
        seen.sides = await live();
        diff.swapSets(); seen.swapped = await live();
        done.push(diff.loadFilesFor("before", [entry("a3.gtl")]), diff.loadFilesFor("after", [entry("b3.gtl")])); seen.compared = await live();
        done.push(diff.loadFilesFor("after", [entry("b4.gtl")])); seen.comparedAgain = await live();
        done.push(diff.loadFilesFor("before", file("a5.gtl")));
        WaffleGerberDiff.close(); seen.diffClosed = await live();
        WaffleGerberViewer.close(); seen.viewerClosed = await live();
        done.push(overlay.loadRawFiles([entry("o3.gtl")])); seen.last = await live();
        await Promise.race([Promise.all(done), new Promise(give => setTimeout(give, 3000))]); // one that nothing ends is in what was seen
      } finally { globalThis.WaffleGerberJobs = jobs; }
      return seen;
    }, TOP_CU);
    assert.deepEqual(reach, {opened: [["opened.gtl"], true], replaced: ["v2.gtl", "o2.gtl"], sides: ["v2.gtl", "o2.gtl", "b1.gtl", "a2.gtl"], swapped: ["v2.gtl", "o2.gtl"],
      compared: ["v2.gtl", "o2.gtl", "a3.gtl with b3.gtl"], comparedAgain: ["v2.gtl", "o2.gtl", "a3.gtl with b4.gtl"], diffClosed: ["v2.gtl", "o2.gtl"], viewerClosed: ["o2.gtl"], last: []});

    assert.deepEqual(errors, [], "zero pageerrors across standalone Gerber Viewer Mode");
    console.log("PASS browser-gerber-viewer-mode: Start page entry, Gerber+Excellon & ZIP drops without project, classification, negative polarity, mirror/flip, mm/mil, hover+click inspect, measure, standalone Gerber-vs-Gerber diff, clean return");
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
