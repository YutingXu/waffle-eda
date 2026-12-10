"use strict";

// Real-browser pointer test for interactive SPICE waveform plots (TRAN linear-X and AC log-X Bode):
// marquee drag-zoom (.ext-plot-band), click cursor A, Shift+click cursor B, right-edge label
// anchoring, Ctrl+wheel zoom, double-click fit, degenerate margin drag, and empty-series guard.
const assert = require("node:assert/strict");
const serveApp = require("../support/browser-app-server.cjs");

async function spicePlotBrowser(browser) {
  const app = await serveApp();
  const page = await browser.newPage({viewport: {width: 1440, height: 940}, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(12000);
  try {
    await page.goto(app.url);
    await page.waitForFunction(() => globalThis.WaffleStartPage?.isOpen() || globalThis.WaffleExtensions?.attached);
    const demo = page.locator("dialog.sp-dialog[open] [data-start-action=demo]");
    const welcome = page.getByRole("button", {name: "Continue to editor", exact: true});
    if (await demo.isVisible()) await demo.click();
    else if (await welcome.isVisible()) await welcome.click();
    await page.waitForFunction(() => globalThis.WaffleExtensions?.attached);

    // Configure the example RC filter + op-amp follower schematic for SPICE simulation.
    await page.evaluate(() => {
      const host = WaffleNavHost, project = host.project();
      const sheet = project.documents.find(d => d.kind === "schematic");
      const part = ref => sheet.items.find(i => i.ref === ref);
      host.edit(() => {
        part("J1").parameters = {"Spice.Prefix": "V", "Spice.Pins": "2 3", DC: "0", AC: "1", PULSE: "0 1 0 1n 1n 1 2"};
        part("U1").parameters = {Spice: "OPAMP"};
      });
    });

    await page.evaluate(async () => {
      await WaffleExtensions.execute("spice.show");
      await WaffleExtensions.execute("spice.setProbes", {nets: "FILTER, VOUT"});
    });

    const getPlots = () => page.evaluate(() => {
      const out = [];
      const walk = v => {
        if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === "object") {
          if (v.type === "plot") out.push(v);
          walk(v.children);
        }
      };
      walk(WaffleExtensions._panel("waffle.spice", "waffle.spice"));
      return out;
    });
    const waitPlots = (pred, arg) => page.waitForFunction(({src, arg}) => {
      const out = [];
      const walk = v => {
        if (Array.isArray(v)) v.forEach(walk);
        else if (v && typeof v === "object") {
          if (v.type === "plot") out.push(v);
          walk(v.children);
        }
      };
      walk(WaffleExtensions._panel("waffle.spice", "waffle.spice"));
      return new Function("plots", "arg", "return (" + src + ")(plots, arg);")(out, arg);
    }, {src: pred.toString(), arg});

    const frameRect = async label => {
      const svg = page.locator(`.ext-plot.is-large.is-interactive svg[aria-label="${label}"]`);
      await svg.scrollIntoViewIfNeeded();
      await svg.waitFor({state: "visible"});
      const frame = svg.locator(".ext-plot-frame");
      const box = await frame.boundingBox();
      const svgBox = await svg.boundingBox();
      assert.ok(box && box.width > 100 && box.height > 80, `${label} plot frame visible`);
      return {svg, box, svgBox, xAt: frac => box.x + box.width * frac, midY: box.y + box.height * 0.5};
    };

    const assertNoNaN = async label => {
      const bad = await page.locator(`svg[aria-label="${label}"]`).evaluate(svg => {
        const issues = [];
        for (const el of svg.querySelectorAll("polyline, line, rect, text")) {
          for (const attr of ["points", "x", "y", "x1", "x2", "y1", "y2", "width", "height"]) {
            const val = el.getAttribute(attr);
            if (val != null && /NaN|Infinity/.test(val)) issues.push(`${el.tagName}.${attr}=${val}`);
          }
        }
        return issues;
      });
      assert.deepEqual(bad, [], `no NaN/Infinity SVG attributes in ${label}`);
    };

    // ---------------------------------------------------------------- 1. TRAN (linear X)
    await page.evaluate(async () => {
      await WaffleExtensions.execute("spice.analysis", "tran");
      await WaffleExtensions.execute("spice.run", {tstop: "500u", tstep: "2u", method: "trap"});
    });
    await waitPlots(p => p.length === 1 && p[0].title === "Transient");
    {
      const tran = await frameRect("Transient");
      await assertNoNaN("Transient");
      const domCheck = await tran.svg.evaluate(svg => {
        const fig = svg.closest("figure");
        return {
          cursors: svg.querySelectorAll("line.ext-plot-cursor").length,
          lines: svg.querySelectorAll("polyline.ext-plot-line").length,
          legend: [...fig.querySelectorAll(".ext-plot-key")].map(n => n.textContent)
        };
      });
      assert.equal(domCheck.cursors, 2, "two dedicated cursor vlines");
      assert.equal(domCheck.lines, 2, "two signal traces only (no fake cursor series)");
      assert.deepEqual(domCheck.legend.sort(), ["FILTER", "VOUT"]);

      // Degenerate drag completely inside the left margin should not trigger zoom.
      const marginX0 = tran.svgBox.x + 4, marginX1 = Math.min(tran.box.x - 4, tran.svgBox.x + 20);
      assert.ok(marginX1 - marginX0 >= 6, "left margin wide enough for degenerate drag test");
      await page.mouse.move(marginX0, tran.midY);
      await page.mouse.down();
      await page.mouse.move(marginX1, tran.midY, {steps: 4});
      await page.mouse.up();
      await page.waitForTimeout(80);
      let plots = await getPlots();
      assert.deepEqual(plots[0].xRange.map(Math.round), [0, 500], "degenerate margin drag does not zoom");

      // Click places cursor A (~100 µs at frac 0.2).
      await page.mouse.click(tran.xAt(0.2), tran.midY);
      await waitPlots(p => Math.abs(p[0].vlines[0].x - 100) < 15);

      // Shift+click places cursor B (~400 µs at frac 0.8).
      await page.keyboard.down("Shift");
      await page.mouse.click(tran.xAt(0.8), tran.midY);
      await page.keyboard.up("Shift");
      await waitPlots(p => Math.abs(p[0].vlines[1].x - 400) < 15);
      const cursorText = await page.locator(".ext-panel table.ext-table").first().innerText();
      assert.match(cursorText, /100\b|9\d\b|10\d\b/, "cursor table shows updated A");

      // Right-edge cursor label anchoring: place cursor B near the right border (frac 0.99).
      const tranRight = await frameRect("Transient");
      await page.keyboard.down("Shift");
      await page.mouse.click(tranRight.xAt(0.99), tranRight.midY);
      await page.keyboard.up("Shift");
      await waitPlots(p => p[0].vlines[1].x > 485);
      const rightLabel = await page.locator('svg[aria-label="Transient"]').evaluate(svg => {
        const lineB = svg.querySelectorAll("line.ext-plot-cursor")[1];
        const textB = [...svg.querySelectorAll("text.ext-plot-tick")].find(t => t.textContent === "B");
        return {anchor: textB?.getAttribute("text-anchor"), tx: Number(textB?.getAttribute("x")), lx: Number(lineB?.getAttribute("x1"))};
      });
      assert.equal(rightLabel.anchor, "end", "right-edge cursor label anchors end to avoid clipping");
      assert.ok(rightLabel.tx < rightLabel.lx, "right-edge cursor label sits left of cursor line");

      // Real pointer drag-zoom with visible .ext-plot-band marquee.
      const tranDrag = await frameRect("Transient");
      await page.mouse.move(tranDrag.xAt(0.2), tranDrag.midY);
      await page.mouse.down();
      await page.mouse.move(tranDrag.xAt(0.6), tranDrag.midY, {steps: 5});
      const bandWidth = await tranDrag.svg.locator("rect.ext-plot-band").evaluate(r => Number(r.getAttribute("width")));
      assert.ok(bandWidth > 100, "marquee .ext-plot-band visible during drag (width=" + bandWidth + ")");
      await page.mouse.up();
      await waitPlots(p => p[0].xRange[0] > 80 && p[0].xRange[0] < 120 && p[0].xRange[1] > 280 && p[0].xRange[1] < 320);

      // Ctrl+wheel zooms around pointer.
      const beforeWheel = (await getPlots())[0].xRange;
      const tranWheel = await frameRect("Transient");
      await page.mouse.move(tranWheel.xAt(0.5), tranWheel.midY);
      await page.keyboard.down("Control");
      await page.mouse.wheel(0, -120);
      await page.keyboard.up("Control");
      await waitPlots((p, prevSpan) => (p[0].xRange[1] - p[0].xRange[0]) < prevSpan * 0.9, beforeWheel[1] - beforeWheel[0]);

      // Double-click fits back to [0, 500] µs.
      const tranFit = await frameRect("Transient");
      await page.mouse.dblclick(tranFit.xAt(0.5), tranFit.midY);
      await waitPlots(p => p[0].xRange[0] < 1 && p[0].xRange[1] > 499);

      // Rapid ⌘+wheel burst across the ms -> µs prefix boundary: every tick calls preventDefault(),
      // and the per-SVG zooming lock drops overlapping ticks so stale ms coordinates are never applied in µs.
      await page.evaluate(async () => {
        await WaffleExtensions.execute("spice.run", {tstop: "5m", tstep: "20u", method: "trap"});
        await WaffleExtensions.execute("spice.zoom", {x0: 0, x1: 1.05});
      });
      await waitPlots(p => p[0].xLabel === "Time (ms)" && Math.abs(p[0].xRange[1] - 1.05) < 0.01);
      const burst = await frameRect("Transient");
      const prevented = await burst.svg.evaluate((svg, {x, y}) => {
        const out = [];
        for (let i = 0; i < 3; i++) {
          const ev = new WheelEvent("wheel", {metaKey: true, deltaY: -120, clientX: x, clientY: y, cancelable: true, bubbles: true});
          svg.dispatchEvent(ev);
          out.push(ev.defaultPrevented);
        }
        return out;
      }, {x: burst.xAt(0.5), y: burst.midY});
      assert.deepEqual(prevented, [true, true, true], "every Ctrl/⌘+wheel tick calls preventDefault()");
      await waitPlots(p => p[0].xLabel === "Time (µs)");
      const afterBurst = (await getPlots())[0].xRange;
      // One 0.8x zoom around midpoint 0.525 ms gives [0.105, 0.945] ms = [105, 945] µs (span 840 µs).
      assert.ok(afterBurst[0] > 95 && afterBurst[0] < 115 && afterBurst[1] > 935 && afterBurst[1] < 955,
        "wheel lock applied exactly one zoom across ms -> µs switch: " + JSON.stringify(afterBurst));
    }

    // ---------------------------------------------------------------- 2. AC (log-X Bode Mag + Phase)
    await page.evaluate(async () => {
      await WaffleExtensions.execute("spice.analysis", "ac");
      await WaffleExtensions.execute("spice.run", {sweep: "dec", points: 20, fstart: "10", fstop: "1meg"});
    });
    await waitPlots(p => p.length === 2 && p[0].title === "Magnitude" && p[1].title === "Phase");
    {
      const mag = await frameRect("Magnitude");
      const phs = await frameRect("Phase");
      await assertNoNaN("Magnitude");
      await assertNoNaN("Phase");

      // Click places cursor A on log-X Magnitude at frac 0.4 -> 10^(1 + 0.4*5) = 1000 Hz.
      // Measuring Phase scrolls the panel, so Magnitude is measured again before the click: since #334 added
      // the Noise, temperature, .step, .meas and Monte Carlo fields, the Bode plots sit below the fold.
      const magClick = await frameRect("Magnitude");
      await page.mouse.click(magClick.xAt(0.4), magClick.midY);
      await waitPlots(p => p.length === 2 && Math.abs(Math.log10(p[0].vlines[0].x) - 3) < 0.15 && Math.abs(Math.log10(p[1].vlines[0].x) - 3) < 0.15);

      // Shift+click places cursor B on log-X Phase at frac 0.6 -> 10^(1 + 0.6*5) = 10000 Hz.
      const phsClick = await frameRect("Phase");
      await page.keyboard.down("Shift");
      await page.mouse.click(phsClick.xAt(0.6), phsClick.midY);
      await page.keyboard.up("Shift");
      await waitPlots(p => p.length === 2 && Math.abs(Math.log10(p[0].vlines[1].x) - 4) < 0.15 && Math.abs(Math.log10(p[1].vlines[1].x) - 4) < 0.15);

      // Real pointer drag-zoom on log-X Magnitude from frac 0.2 (100 Hz) to frac 0.6 (10 kHz).
      const magDrag = await frameRect("Magnitude");
      await page.mouse.move(magDrag.xAt(0.2), magDrag.midY);
      await page.mouse.down();
      await page.mouse.move(magDrag.xAt(0.6), magDrag.midY, {steps: 5});
      const logBand = await magDrag.svg.locator("rect.ext-plot-band").evaluate(r => ({
        x: Number(r.getAttribute("x")),
        width: Number(r.getAttribute("width"))
      }));
      // Plot frame width in SVG units is W - L - R = 560 - 52 - 48 = 460; 0.4 of 460 = 184.
      assert.ok(logBand.width > 150 && logBand.width < 220, "log-X marquee band width matches axis space (got " + logBand.width + ")");
      await page.mouse.up();
      await waitPlots(p => p.length === 2
        && Math.abs(Math.log10(p[0].xRange[0]) - 2) < 0.15 && Math.abs(Math.log10(p[0].xRange[1]) - 4) < 0.15
        && Math.abs(Math.log10(p[1].xRange[0]) - 2) < 0.15 && Math.abs(Math.log10(p[1].xRange[1]) - 4) < 0.15);
      await assertNoNaN("Magnitude");
      await assertNoNaN("Phase");

      // Ctrl+wheel zoom on log-X Phase narrows both plots in log space.
      const beforeAcWheel = (await getPlots())[0].xRange;
      const prevLogSpan = Math.log10(beforeAcWheel[1]) - Math.log10(beforeAcWheel[0]);
      const phsWheel = await frameRect("Phase");
      await page.mouse.move(phsWheel.xAt(0.5), phsWheel.midY);
      await page.keyboard.down("Control");
      await page.mouse.wheel(0, -120);
      await page.keyboard.up("Control");
      await waitPlots((p, prev) => p.length === 2 && (Math.log10(p[0].xRange[1]) - Math.log10(p[0].xRange[0])) < prev * 0.9, prevLogSpan);

      // Double-click fits both log-X plots back to [10, 1e6] Hz.
      const magFit = await frameRect("Magnitude");
      await page.mouse.dblclick(magFit.xAt(0.5), magFit.midY);
      await waitPlots(p => p.length === 2 && p[0].xRange[0] < 11 && p[0].xRange[1] > 9.9e5 && p[1].xRange[0] < 11 && p[1].xRange[1] > 9.9e5);
    }

    assert.deepEqual(errors, [], "no uncaught page errors");
    console.log("PASS SPICE interactive plots (TRAN linear-X & AC log-X Bode): drag-zoom band, click A, Shift+click B, right-edge label anchor, Ctrl+wheel zoom, dblclick fit");
  } finally {
    await page.close();
    await app.close();
  }
}

module.exports = spicePlotBrowser;

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => (process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"}),
    browser => spicePlotBrowser(browser),
    error => { console.error(error); process.exitCode = 1; }
  );
}
