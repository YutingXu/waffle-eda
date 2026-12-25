"use strict";
// End-to-end browser test for WaffleToolWindow (OS tear-off popup + multi-document UI plumbing).
// Run: node tests/ui/browser-tool-window.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

async function testToolWindow(browser) {
  const context = await browser.newContext({viewport: {width: 1400, height: 900}, reducedMotion: "reduce"});
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push("main: " + e.message));
  page.setDefaultTimeout(8000);
  const frames = (p, n = 2) => p.evaluate(n => new Promise(done => {
    const step = () => --n ? requestAnimationFrame(step) : done();
    requestAnimationFrame(step);
  }), n);
  // The tab strip of the dock group a tool is in: its title bar, which carries the tool's own controls.
  const strip = id => page.locator('.dock-group:has([data-tool-surface="' + id + '"]) > .dock-tabs');

  try {
    await page.goto(pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText: "Sensor board"}).waitFor();
    await page.evaluate(() => WaffleLazy.need(["WaffleDock", "WaffleToolSurface", "WaffleToolWindow"]));

    // 1. Open a tearable tool containing a <select>, scrollable content, SVG icon, live button, and tooltip.
    await page.evaluate(async () => {
      window.__toolClicks = 0;
      window.__toolSelectValues = [];
      const K = await WaffleLazy.need("WaffleUIKit");
      const handle = await WaffleShell.openTool({isCurrent: () => true,
        id: "tearoff-test-tool",
        title: "Tearoff Test",
        scope: "pcb",
        defaultSize: {w: 600, h: 420},
        minSize: {w: 300, h: 240},
        preferredDockArea: "right",
        build(ctx) {
          window.__toolCtx = ctx;
          const doc = ctx.doc();
          const wrap = doc.createElement("div");
          wrap.className = "tearoff-test-wrap";
          wrap.style.cssText = "display:flex;flex-direction:column;gap:8px;height:100%";

          const sel = K.select([["alpha", "Alpha"], ["beta", "Beta"], ["gamma", "Gamma"]], {
            value: "alpha",
            label: "Mode",
            onChange: v => window.__toolSelectValues.push(v),
          });
          sel.classList.add("tearoff-select");

          const btn = K.button("Increment", {
            variant: "primary",
            title: "Increment main counter",
            run: () => { window.__toolClicks++; },
          });
          btn.classList.add("tearoff-btn");
          const ic = K.icon("board");
          ic.classList.add("tearoff-icon");
          btn.prepend(ic);

          const scroller = doc.createElement("div");
          scroller.className = "tearoff-scroller";
          scroller.style.cssText = "flex:1 1 0;min-height:0;overflow:auto;border:1px solid var(--line)";
          const inner = doc.createElement("div");
          inner.style.height = "900px";
          inner.textContent = "Scrollable body";
          scroller.append(inner);

          wrap.append(K.propRow("Mode", sel), btn, scroller);
          return wrap;
        },
      });
      window.__toolRootRef = handle.root;
    });

    await frames(page, 3);

    // Trigger overlay scrollbar in main window BEFORE tear-off to verify no orphaned thumbs stay behind.
    await page.locator(".tearoff-scroller").evaluate(el => {
      el.scrollTop = 120;
      el.dispatchEvent(new Event("scroll", {bubbles: false}));
    });
    await page.waitForFunction(() => !!document.querySelector(".ui-scroll-thumb[data-shown]"));

    // 2. Click Pop out synchronously and capture the popup page.
    const popBtn = strip("tearoff-test-tool").locator('.ui-tool-strip-end button[aria-label="Pop out Tearoff Test to window"]');
    const [popupPage] = await Promise.all([
      context.waitForEvent("page"),
      popBtn.click(),
    ]);
    popupPage.on("pageerror", e => errors.push("popup: " + e.message));
    popupPage.setDefaultTimeout(8000);

    // 3. Wait for popup DOM to receive .ui-tool-surface[data-dock-host="window"].
    await popupPage.locator('.ui-tool-surface[data-tool-surface="tearoff-test-tool"][data-dock-host="window"]').waitFor();
    await frames(popupPage, 3);
    await frames(page, 2);
    assert.equal(await page.locator(".ui-scroll-thumb").count(), 0, "no orphaned .ui-scroll-thumb left in main window after tear-off");
    // The window has no tab strip: the controls the strip carried went with the tool, into its header.
    assert.equal(await page.locator(".ui-tool-strip-lead > *, .ui-tool-strip-end > *").count(), 0, "nothing of the tool is left in the editor's tab strips");
    assert.deepEqual(await popupPage.evaluate(() => [...document.querySelectorAll(".ui-tool-head button")].filter(b => b.getClientRects().length).map(b => b.textContent)),
      ["Dock back"], "the torn-off window's header shows Dock back");
    // Adoption into the popup's document drops layout: the scroll offset and the keyboard focus are put back.
    const carried = await popupPage.evaluate(() => ({
      scrollTop: document.querySelector(".tearoff-scroller").scrollTop,
      focusInTool: !!document.activeElement?.closest?.('[data-tool-surface="tearoff-test-tool"]'),
    }));
    assert.deepEqual(carried, {scrollTop: 120, focusInTool: true}, "tear-off keeps the scroll offset and moves focus into the tool");

    // A key sequence goes on in the window: its next key is the app's, as long as it waits.
    await page.evaluate(() => WaffleKeymap.setPreset("vscode"));
    const zen = () => page.evaluate(() => document.body.classList.contains("dock-zen"));
    for (const [what, between, on] of [["Z alone", null, false], ["Ctrl+K, a press, Z", () => popupPage.mouse.click(5, 5), false], ["Ctrl+K Z", () => {}, true], ["Ctrl+K Z again", () => {}, false]]) {
      await popupPage.locator(".tearoff-btn").focus();
      if (between) { await popupPage.keyboard.press("ControlOrMeta+k"); assert.equal(await page.evaluate(() => WaffleNavHost.sequencePending()), true, what); await between(); }
      await popupPage.keyboard.press("z"); await frames(page, 2);
      assert.equal(await zen(), on, what); assert.equal(await page.evaluate(() => WaffleNavHost.sequencePending()), false, what);
    }
    await page.evaluate(() => WaffleKeymap.setPreset("altium"));

    // 4. Verify icon-bank, computed CSS, overlay scrollbar, select popup, live theme sync, live callback, and zero quirks.
    const visualCheck = await popupPage.evaluate(() => {
      const root = document.querySelector('[data-tool-surface="tearoff-test-tool"]');
      const head = root?.querySelector(".ui-tool-head");
      const headCss = head ? getComputedStyle(head) : null;
      const rootCss = root ? getComputedStyle(root) : null;
      const bank = document.querySelector("svg.icon-bank");
      const boardSym = bank?.querySelector("#i-board");
      const btn = root?.querySelector(".tearoff-btn");
      return {
        hasBank: !!bank,
        hasBoardSym: !!boardSym,
        headDisplay: headCss?.display,
        rootBg: rootCss?.backgroundColor,
        btnBg: btn ? getComputedStyle(btn).backgroundColor : null,
        title: document.title,
      };
    });
    assert.equal(visualCheck.hasBank, true, "SVG icon-bank cloned into popup");
    assert.equal(visualCheck.hasBoardSym, true, "#i-board symbol present in popup");
    assert.equal(visualCheck.headDisplay, "flex", "tool header styled with flex layout");
    assert.notEqual(visualCheck.rootBg, "rgba(0, 0, 0, 0)", "tool surface has themed background color");
    assert.notEqual(visualCheck.btnBg, "rgba(0, 0, 0, 0)", "primary button has themed background fill");
    assert.ok(visualCheck.title.startsWith("Tearoff Test — "), "popup document.title carries tool and project name: " + visualCheck.title);

    // Live title sync: ctx.setTitle updates popup document.title live.
    await page.evaluate(() => window.__toolCtx.setTitle("Live Renamed Tool"));
    await popupPage.waitForFunction(() => document.title.startsWith("Live Renamed Tool — "));
    await page.evaluate(() => window.__toolCtx.setTitle("Tearoff Test"));
    await popupPage.waitForFunction(() => document.title.startsWith("Tearoff Test — "));

    // Overlay scrollbar: scroll inside popup and verify .ui-scroll-thumb[data-shown] renders in popup document.
    await popupPage.locator(".tearoff-scroller").evaluate(el => {
      el.scrollTop = 180;
      el.dispatchEvent(new Event("scroll", {bubbles: false}));
    });
    await popupPage.waitForFunction(() => !!document.querySelector(".ui-scroll-thumb[data-shown]"));
    const thumbInPopup = await popupPage.locator(".ui-scroll-thumb[data-shown]").count();
    assert.ok(thumbInPopup >= 1, "WaffleOverlayScroll renders .ui-scroll-thumb inside popup document");

    // Select popup: click <select> in popup -> WaffleSelectPopup opens inside popup (not main page) and updates value.
    await popupPage.locator(".tearoff-select").click();
    await popupPage.locator("#ui-select-list.ui-select-list").waitFor();
    assert.equal(await page.locator("#ui-select-list").count(), 0, "select popup does not open in main document");
    await popupPage.locator('#ui-select-list .ui-select-option', {hasText: "Gamma"}).click();
    const selectState = await page.evaluate(() => ({
      values: window.__toolSelectValues,
      current: window.__toolRootRef?.querySelector(".tearoff-select")?.value,
    }));
    assert.deepEqual(selectState.values, ["gamma"], "select change handler fired in main realm");
    assert.equal(selectState.current, "gamma", "select element value updated");

    // Live theme sync: toggle data-theme on main document -> popup html mirrors it live.
    const initialTheme = await page.evaluate(() => document.documentElement.dataset.theme || "dark");
    const nextTheme = initialTheme === "dark" ? "light" : "dark";
    await page.evaluate(t => { document.documentElement.dataset.theme = t; }, nextTheme);
    await popupPage.waitForFunction(t => document.documentElement.dataset.theme === t, nextTheme);
    assert.equal(await popupPage.evaluate(() => document.documentElement.dataset.theme), nextTheme, "popup mirrors data-theme live");
    await page.evaluate(t => { document.documentElement.dataset.theme = t; }, initialTheme);

    // Live callback button in popup mutates main JS realm synchronously.
    await popupPage.locator(".tearoff-btn").click();
    assert.equal(await page.evaluate(() => window.__toolClicks), 1, "clicking button in popup invokes main-realm callback immediately");

    // Zero quirks inside popup: context menu prevented, chrome unselectable, arrow cursor on buttons.
    const popupQuirks = await popupPage.evaluate(() => {
      const btn = document.querySelector(".tearoff-btn");
      const head = document.querySelector(".ui-tool-head");
      const ev = new MouseEvent("contextmenu", {bubbles: true, cancelable: true});
      head.dispatchEvent(ev);
      return {
        contextPrevented: ev.defaultPrevented,
        headSelect: getComputedStyle(head).userSelect,
        btnCursor: getComputedStyle(btn).cursor,
        nativeTitles: [...document.querySelectorAll("[title]")].filter(n => n.localName !== "title").length,
      };
    });
    assert.equal(popupQuirks.contextPrevented, true, "popup cancels browser context menu");
    assert.equal(popupQuirks.headSelect, "none", "popup chrome text is unselectable");
    assert.equal(popupQuirks.btnCursor, "default", "popup button uses arrow cursor");
    assert.equal(popupQuirks.nativeTitles, 0, "popup converts title attributes to custom tooltips");

    // 5. Click "Dock back" in popup -> popup closes and exact same root returns into main #properties with data-dock-host="right".
    const closedPromise = popupPage.waitForEvent("close");
    await popupPage.locator('.ui-tool-surface[data-tool-surface="tearoff-test-tool"] button', {hasText: "Dock back"}).click();
    await closedPromise;
    await frames(page, 3);

    const redocked = await page.evaluate(() => {
      const root = document.querySelector('[data-tool-surface="tearoff-test-tool"]');
      return {
        sameNode: root === window.__toolRootRef,
        inProperties: !!root?.closest("#properties"),
        host: root?.dataset.dockHost,
        selectValue: root?.querySelector(".tearoff-select")?.value,
      };
    });
    assert.equal(redocked.sameNode, true, "exact same .ui-tool-surface DOM node returned after Dock back");
    assert.equal(redocked.inProperties, true, "redocked into #properties");
    assert.equal(redocked.host, "right", "data-dock-host updated to right");
    assert.equal(redocked.selectValue, "gamma", "control state preserved across detach and redock");

    // 6. Drag-outside-viewport tear-off trigger in dock.js.
    await strip("tearoff-test-tool").locator('.ui-tool-strip-end button[aria-label="Float Tearoff Test"]').click();
    await frames(page, 3);
    const headBox = await page.locator("#dock-tab-tearoff-test-tool").boundingBox();
    await page.mouse.move(headBox.x + headBox.width / 2, headBox.y + headBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(-40, 120, {steps: 6});
    await frames(page, 2);
    const ghostText = await page.locator(".dock-ghost").textContent();
    assert.equal(ghostText, "Detach to window", "dragging >=24px outside viewport updates ghost to Detach to window");

    const [popup2] = await Promise.all([
      context.waitForEvent("page"),
      page.mouse.up(),
    ]);
    popup2.setDefaultTimeout(8000);
    await popup2.locator('.ui-tool-surface[data-tool-surface="tearoff-test-tool"][data-dock-host="window"]').waitFor();
    // Verify onNativeEvent handles "kind" for closed event cleanly.
    const closed2 = popup2.waitForEvent("close");
    await page.evaluate(() => WaffleToolWindow.onNativeEvent({kind: "closed", panelId: "tearoff-test-tool"}));
    await closed2;
    await frames(page, 2);
    assert.equal(await page.evaluate(() => WaffleToolWindow.isOpen("tearoff-test-tool")), false, "onNativeEvent({kind:'closed'}) closes tool window");

    // 7. Native move events. A window resized from its left or top edge also changes position, and
    //    the hosts report that as a move: it must not dock the tool. A real drag onto a dock does.
    await page.evaluate(async () => {
      window.__openFeatures = [];
      const open = window.open;
      window.open = (...a) => { window.__openFeatures.push(a[2]); return open.apply(window, a); };
      await WaffleShell.openTool({isCurrent: () => true, id: "geom-tool", title: "Geometry", scope: "pcb", defaultSize: {w: 520, h: 400}, minSize: {w: 300, h: 240},
        build(ctx) { const d = ctx.doc().createElement("div"); d.textContent = "Geometry"; return d; }});
    });
    await frames(page, 3);
    const popGeom = () => strip("geom-tool").locator('.ui-tool-strip-end button[aria-label="Pop out Geometry to window"]');
    const [geom1] = await Promise.all([context.waitForEvent("page"), popGeom().click()]);
    await geom1.locator('.ui-tool-surface[data-tool-surface="geom-tool"][data-dock-host="window"]').waitFor();
    const moves = await page.evaluate(async () => {
      const Prefs = await WaffleLazy.need("WafflePrefs");
      const r = document.getElementById("properties").getBoundingClientRect();
      const at = {clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2)};
      const send = (kind, bounds, point = at) => WaffleToolWindow.onNativeEvent({kind, panelId: "geom-tool", bounds, ...point});
      const out = {target: !!WaffleDock.previewExternalDrop("geom-tool", at.clientX, at.clientY)};
      WaffleDock.clearExternalDrop();
      // Left-edge resize: x and w change together, released over the right dock.
      send("moved", {x: 300, y: 200, w: 520, h: 400});
      send("moved", {x: 280, y: 200, w: 540, h: 400});
      send("moved", {x: 250, y: 200, w: 570, h: 400});
      out.previewWhileResizing = !!document.querySelector(".dock-preview:not([hidden])");
      send("dropped", {x: 250, y: 200, w: 570, h: 400});
      out.afterResize = WaffleToolWindow.isOpen("geom-tool");
      // A move that ends away from any dock stays a window and saves where it ended, once.
      let writes = 0;
      const off = Prefs.on(e => { if (e?.key === "workbench.toolSlots") writes++; });
      for (let i = 0; i < 12; i++) send("moved", {x: 333 + i - 11, y: 222, w: 570, h: 400}, {clientX: -500, clientY: -500});
      out.writesWhileMoving = writes;
      send("dropped", {x: 333, y: 222, w: 570, h: 400}, {clientX: -500, clientY: -500});
      out.writesAfterDrop = writes;
      off();
      out.afterMoveAway = WaffleToolWindow.isOpen("geom-tool");
      out.slot = WafflePref.get("workbench.toolSlots")?.["geom-tool"];
      return out;
    });
    assert.equal(moves.target, true, "the release point is a dock target");
    assert.equal(moves.afterResize, true, "a resize released over a dock leaves the tool in its window");
    assert.equal(moves.afterMoveAway, true, "a move released away from the docks leaves the tool in its window");
    assert.deepEqual(moves.slot, {where: "window", x: 333, y: 222, w: 570, h: 400}, "the window rectangle is saved when the move ends");
    assert.deepEqual([moves.writesWhileMoving, moves.writesAfterDrop], [0, 1], "preferences are written once per move, not per event");
    // A real drag (constant size) released over the right dock docks the tool there.
    const geomClosed = geom1.waitForEvent("close");
    await page.evaluate(() => {
      const r = document.getElementById("properties").getBoundingClientRect();
      const at = {clientX: Math.round(r.left + r.width / 2), clientY: Math.round(r.top + r.height / 2)};
      WaffleToolWindow.onNativeEvent({kind: "moved", panelId: "geom-tool", bounds: {x: 340, y: 230, w: 570, h: 400}, ...at});
      WaffleToolWindow.onNativeEvent({kind: "moved", panelId: "geom-tool", bounds: {x: 360, y: 240, w: 570, h: 400}, ...at});
      WaffleToolWindow.onNativeEvent({kind: "dropped", panelId: "geom-tool", bounds: {x: 360, y: 240, w: 570, h: 400}, ...at});
    });
    await geomClosed;
    await frames(page, 3);
    const docked = await page.evaluate(() => ({window: WaffleToolWindow.isOpen("geom-tool"), host: document.querySelector('[data-tool-surface="geom-tool"]')?.dataset.dockHost,
      slot: WafflePref.get("workbench.toolSlots")?.["geom-tool"]}));
    assert.deepEqual({window: docked.window, host: docked.host}, {window: false, host: "right"}, "a drag released over a dock docks the tool");
    assert.deepEqual(docked.slot?.win, {x: 360, y: 240, w: 570, h: 400}, "the last window rectangle outlives the dock-back");
    // Pop out again: the window reopens where it last was.
    const [geom2] = await Promise.all([context.waitForEvent("page"), popGeom().click()]);
    await geom2.locator('.ui-tool-surface[data-tool-surface="geom-tool"][data-dock-host="window"]').waitFor();
    const features = await page.evaluate(() => window.__openFeatures.at(-1));
    assert.match(features, /width=570,height=400,left=360,top=240/, "Pop out reuses the saved window rectangle: " + features);
    // A file dropped on the popup must not navigate it away from the tool.
    const dropGuard = await geom2.evaluate(() => {
      const over = new DragEvent("dragover", {bubbles: true, cancelable: true}), drop = new DragEvent("drop", {bubbles: true, cancelable: true});
      document.body.dispatchEvent(over); document.body.dispatchEvent(drop);
      return [over.defaultPrevented, drop.defaultPrevented];
    });
    assert.deepEqual(dropGuard, [true, true], "the popup cancels file drops");
    const geom2Closed = geom2.waitForEvent("close");
    await page.evaluate(() => WaffleToolSurface.get("geom-tool").close());
    await geom2Closed;

    // 8. Translation. A tool surface is shell text like the dialog it replaced: its controls (in its
    //    tab strip, and in the header of a torn-off window) and its body are translated, in the editor and in a torn-off window (the pseudo-locale
    //    wraps every catalogue string in brackets).
    await page.evaluate(async () => {
      await WaffleI18n.setLocale("en-XA");
      const K = await WaffleLazy.need("WaffleUIKit");
      await WaffleShell.openTool({isCurrent: () => true, id: "locale-tool", title: "Locale", scope: "pcb",
        build(ctx) { const d = ctx.doc().createElement("div"); d.append(K.button("Apply", {variant: "primary", doc: ctx.doc()})); return d; }});
    });
    const localeRoot = page.locator('[data-tool-surface="locale-tool"]');
    await page.waitForFunction(() => /^\[/.test(document.querySelector('[data-tool-surface="locale-tool"] .ui-tool-content button')?.textContent || ""));
    const bracketed = text => /^\[.+\]$/.test(text || "");
    const inEditor = await localeRoot.evaluate(root => ({
      controls: [...root.closest(".dock-group").querySelectorAll(":scope > .dock-tabs .ui-tool-strip-end button, .ui-tool-controls button")].filter(b => !b.hidden).map(b => b.getAttribute("aria-label")),
      body: root.querySelector(".ui-tool-content button").textContent,
    }));
    assert.ok(inEditor.controls.length === 2 && inEditor.controls.every(bracketed), "the tool's controls are translated: " + inEditor.controls.join(" | "));
    assert.ok(bracketed(inEditor.body), "the tool body is translated: " + inEditor.body);
    const [localePopup] = await Promise.all([context.waitForEvent("page"),
      strip("locale-tool").locator(".ui-tool-strip-end button:not([hidden])").first().click()]);
    await localePopup.locator('[data-tool-surface="locale-tool"][data-dock-host="window"]').waitFor();
    // Text a tool adds after it was torn off is translated in the window's own document.
    await page.evaluate(() => {
      const root = WaffleToolSurface.get("locale-tool").root, late = root.ownerDocument.createElement("button");
      late.className = "ui-button locale-late"; late.textContent = "Cancel";
      root.querySelector(".ui-tool-content").append(late);
    });
    await localePopup.waitForFunction(() => /^\[/.test(document.querySelector(".locale-late")?.textContent || ""));
    assert.ok(bracketed(await localePopup.locator(".ui-tool-controls button:not([hidden])").first().textContent()), "Dock back is translated in the torn-off window");
    const localeClosed = localePopup.waitForEvent("close");
    await page.evaluate(() => WaffleToolSurface.get("locale-tool").close());
    await localeClosed;

    assert.deepEqual(errors, [], "zero page errors in main and popup windows");
    console.log("browser-tool-window: ok");
  } finally {
    await context.close();
  }
}

module.exports = testToolWindow;

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"},
    browser => testToolWindow(browser),
    error => { console.error(error); process.exitCode = 1; });
}
