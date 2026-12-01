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
      const handle = await WaffleShell.openTool({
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

    // 2. Click Pop out to window synchronously and capture the popup page.
    const popBtn = page.locator('[data-tool-surface="tearoff-test-tool"] .ui-tool-controls button[aria-label="Pop out to window"]');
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
    await page.locator('[data-tool-surface="tearoff-test-tool"] .ui-tool-controls button[aria-label="Float panel"]').click();
    await frames(page, 3);
    const headBox = await page.locator('[data-tool-surface="tearoff-test-tool"] > .ui-tool-head').boundingBox();
    await page.mouse.move(headBox.x + 80, headBox.y + headBox.height / 2);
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
