"use strict";
// End-to-end browser test for WaffleShell.openTool / WaffleToolSurface + WaffleDock transient tools.
// Run: node tests/ui/browser-tool-surface.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

async function testToolSurface(browser) {
  const page = await browser.newPage({viewport: {width: 1400, height: 900}, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(8000);
  const frames = (n = 2) => page.evaluate(n => new Promise(done => {
    const step = () => --n ? requestAnimationFrame(step) : done();
    requestAnimationFrame(step);
  }), n);

  try {
    await page.goto(pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText: "Sensor board"}).waitFor();
    await page.evaluate(() => WaffleLazy.need(["WaffleDock", "WaffleToolSurface"]));

    // 1. Open floating by default. The float's tab strip is its title bar, as for every panel: the
    //    tab names the tool and carries its close, and the tool's own header keeps the host controls.
    const opened = await page.evaluate(async () => {
      window.__toolEvents = {reuse: [], host: [], closed: 0};
      const K = await WaffleLazy.need("WaffleUIKit");
      await WaffleShell.openTool({
        id: "test-tool",
        title: "Test Tool",
        scope: "pcb",
        defaultSize: {w: 640, h: 420},
        minSize: {w: 300, h: 260},
        preferredDockArea: "right",
        build(ctx) {
          const wrap = ctx.doc().createElement("div");
          wrap.className = "test-tool-body";
          const btn = K.button("Apply", {variant: "primary", run: () => {}});
          btn.classList.add("test-tool-apply");
          wrap.append(K.propRow("Spacing", K.field({type: "number", value: "0.5", unit: "mm", label: "Spacing"})), btn);
          return wrap;
        },
        onReuse(ctx, args) { window.__toolEvents.reuse.push(args); },
        onHostChange(st) { window.__toolEvents.host.push(st); },
        onClose() { window.__toolEvents.closed++; },
      });
      const root = document.querySelector('[data-tool-surface="test-tool"]');
      const floatEl = root?.closest("#dock-floats > .dock-float");
      const strip = floatEl?.querySelector(":scope > .dock-group > .dock-tabs"), tab = strip?.querySelector('[data-dock-tab="test-tool"]');
      const shown = n => !!n?.getClientRects().length;
      const rect = root.getBoundingClientRect();
      const floatRect = floatEl.getBoundingClientRect();
      return {
        inFloats: !!floatEl,
        strip: shown(strip), tab: tab?.textContent, tabClose: strip?.querySelector('[data-dock-close="test-tool"]')?.getAttribute("aria-label"),
        headTitleShown: shown(root.querySelector(".ui-tool-title")), headCloseShown: shown(root.querySelector(".ui-tool-close-btn")),
        headControls: [...root.querySelectorAll(".ui-tool-controls button")].filter(shown).map(b => b.getAttribute("aria-label")),
        title: root.querySelector(".ui-tool-title")?.textContent, label: root.getAttribute("aria-label"),
        host: root.dataset.dockHost,
        tabbed: root.dataset.dockTabbed,
        width: Math.round(rect.width),
        floatWidth: Math.round(floatRect.width),
      };
    });
    assert.equal(opened.inFloats, true, "opens inside #dock-floats");
    assert.deepEqual({strip: opened.strip, tab: opened.tab, tabClose: opened.tabClose}, {strip: true, tab: "Test Tool", tabClose: "Close Test Tool"},
      "the float's tab strip names the tool and closes it");
    assert.deepEqual({title: opened.headTitleShown, close: opened.headCloseShown}, {title: false, close: false}, "the tool header does not repeat the tab's title and close");
    assert.deepEqual(opened.headControls, ["Dock to side", "Pop out to window"], "the tool header keeps the host controls");
    assert.deepEqual([opened.title, opened.label], ["Test Tool", "Test Tool"], "the surface keeps its short title as its name");
    assert.equal(opened.host, "float");
    assert.equal(opened.tabbed, "true", "every panel has its tab, a lone floating tool too");
    assert.equal(opened.floatWidth, 640);
    assert.ok(opened.width >= 638 && opened.width <= 640);

    // 2. Re-opening with same id invokes onReuse instead of duplicating.
    const reused = await page.evaluate(async () => {
      await WaffleShell.openTool({
        id: "test-tool",
        title: "Test Tool",
        args: {mode: "edge"},
        build() { return document.createElement("div"); },
      });
      return {
        count: document.querySelectorAll('[data-tool-surface="test-tool"]').length,
        reuse: window.__toolEvents.reuse,
      };
    });
    assert.equal(reused.count, 1, "deduplicates open tool");
    assert.deepEqual(reused.reuse, [{mode: "edge"}], "passes args to onReuse");

    // 3. Click Dock button -> docks to right side bar (#properties) with short tab title and narrow width.
    await page.locator('[data-tool-surface="test-tool"] .ui-tool-controls button[aria-label="Dock to side"]').click();
    await frames(3);
    const dockedRight = await page.evaluate(() => {
      const root = document.querySelector('[data-tool-surface="test-tool"]');
      const tab = document.getElementById("dock-tab-test-tool");
      return {
        inProperties: !!root?.closest("#properties"),
        host: root?.dataset.dockHost,
        tabbed: root?.dataset.dockTabbed,
        tabText: tab?.textContent,
        width: Math.round(root?.getBoundingClientRect().width || 0),
        titleVisible: root ? getComputedStyle(root.querySelector(".ui-tool-title")).display !== "none" : false,
      };
    });
    assert.equal(dockedRight.inProperties, true, "docked inside #properties");
    assert.equal(dockedRight.host, "right");
    assert.equal(dockedRight.tabbed, "true");
    assert.equal(dockedRight.tabText, "Test Tool", "dock tab uses short title");
    assert.ok(dockedRight.width > 0 && dockedRight.width < 420, "docked width fits narrow container query: " + dockedRight.width);
    assert.equal(dockedRight.titleVisible, false, "duplicate header title hides when tabbed");

    // 4. Float back via header button, then drag .ui-tool-head to left edge -> preview appears & docks left.
    await page.locator('[data-tool-surface="test-tool"] .ui-tool-controls button[aria-label="Float panel"]').click();
    await frames(3);
    const headBox = await page.locator('[data-tool-surface="test-tool"] > .ui-tool-head').boundingBox();
    const editorBox = await page.locator("#editor-area").boundingBox();
    await page.mouse.move(headBox.x + 80, headBox.y + headBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(editorBox.x + 20, editorBox.y + editorBox.height / 2, {steps: 8});
    await frames(2);
    const previewShown = await page.evaluate(() => {
      const p = document.querySelector(".dock-preview");
      return !!p && !p.hidden && p.getBoundingClientRect().width > 50;
    });
    assert.equal(previewShown, true, "dragging .ui-tool-head shows .dock-preview over dock edge");
    await page.mouse.up();
    await frames(3);
    const dockedLeft = await page.evaluate(() => {
      const root = document.querySelector('[data-tool-surface="test-tool"]');
      return {inNavigator: !!root?.closest("#navigator"), host: root?.dataset.dockHost};
    });
    assert.equal(dockedLeft.inNavigator, true, "dropped into #navigator");
    assert.equal(dockedLeft.host, "left");

    // 5. Verify workbench.layout stays clean and workbench.toolSlots persists across close & reopen.
    await page.waitForTimeout(200);
    const prefCheck = await page.evaluate(() => {
      const layoutStr = JSON.stringify(WafflePref.get("workbench.layout") || {});
      const slot = WafflePref.get("workbench.toolSlots")?.["test-tool"];
      return {inLayout: layoutStr.includes("test-tool"), slot};
    });
    assert.equal(prefCheck.inLayout, false, "workbench.layout never persists transient tools");
    assert.equal(prefCheck.slot?.where, "left", "workbench.toolSlots persists tool placement");

    // 6. Escape inside docked transient tool keeps it open and returns focus to canvas;
    //    Escape inside floating transient tool closes it cleanly.
    await page.locator('[data-tool-surface="test-tool"] .test-tool-apply').focus();
    await page.keyboard.press("Escape");
    await frames(3);
    const afterDockedEsc = await page.evaluate(() => ({
      present: !!document.querySelector('[data-tool-surface="test-tool"]'),
      closed: window.__toolEvents.closed,
      canvasFocused: document.activeElement?.id === "canvas",
    }));
    assert.equal(afterDockedEsc.present, true, "Escape keeps docked transient tool open");
    assert.equal(afterDockedEsc.closed, 0, "onClose not fired for docked Escape");
    assert.equal(afterDockedEsc.canvasFocused, true, "docked Escape returns focus to canvas");

    // Close via surface close button and reopen -> restores remembered "left" slot.
    await page.locator('[data-dock-close="test-tool"]').click();
    await frames(3);
    assert.equal(await page.evaluate(() => !!document.querySelector('[data-tool-surface="test-tool"]')), false, "tab close closes docked tool");
    assert.equal(await page.evaluate(() => window.__toolEvents.closed), 1, "onClose invoked once on tab close");

    await page.evaluate(() => WaffleShell.openTool({
      id: "test-tool",
      title: "Test Tool",
      scope: "pcb",
      defaultHost: "float",
      build(ctx) {
        const wrap = ctx.doc().createElement("div");
        const btn = WaffleUIKit.button("Apply", {variant: "primary", run: () => {}});
        btn.classList.add("test-tool-apply");
        wrap.append(btn);
        return wrap;
      },
      onClose() { window.__toolEvents.closed++; },
    }));
    await frames(3);
    const reopenedHost = await page.evaluate(() => document.querySelector('[data-tool-surface="test-tool"]')?.dataset.dockHost);
    assert.equal(reopenedHost, "left", "reopening restores saved workbench.toolSlots placement");

    // Float and press Escape -> closes floating transient tool.
    await page.locator('[data-tool-surface="test-tool"] .ui-tool-controls button[aria-label="Float panel"]').click();
    await frames(3);
    await page.locator('[data-tool-surface="test-tool"] .test-tool-apply').focus();
    await page.keyboard.press("Escape");
    await frames(3);
    const afterFloatEsc = await page.evaluate(() => ({
      present: !!document.querySelector('[data-tool-surface="test-tool"]'),
      closed: window.__toolEvents.closed,
    }));
    assert.equal(afterFloatEsc.present, false, "Escape closes focused floating transient tool");
    assert.equal(afterFloatEsc.closed, 2, "onClose invoked on floating Escape");

    // Reopen again for quirks audit.
    await page.evaluate(() => WaffleShell.openTool({
      id: "test-tool",
      title: "Test Tool",
      scope: "pcb",
      defaultHost: "float",
      build() { return document.createElement("div"); },
    }));
    await frames(3);

    // 7. Zero browser quirks inside the tool surface.
    const quirks = await page.evaluate(() => {
      const out = [];
      for (const n of document.querySelectorAll('[data-tool-surface="test-tool"] *')) {
        if (!n.getClientRects().length) continue;
        const cs = getComputedStyle(n);
        if (/pointer|grab/.test(cs.cursor) && !n.matches("a[href]")) out.push("cursor " + cs.cursor + " on " + n.className);
        const field = n.closest("input,textarea,[contenteditable=true],.ui-selectable,pre,code,output");
        if (!field && cs.userSelect !== "none" && [...n.childNodes].some(c => c.nodeType === 3 && c.textContent.trim()))
          out.push("selectable text on " + n.className);
      }
      return out;
    });
    assert.deepEqual(quirks, [], "zero browser quirks inside tool surface");

    // 8. A second open reaches the live instance. Tools keep their reuse hook in variables that
    //    only build() sets, so the hook of a spec that never built knows nothing: the surface
    //    must call the open instance's hook with the new call's args.
    const reuse = await page.evaluate(async () => {
      const log = [];
      const open = (name, args) => {
        let onArgs = null; // set by build, as the migrated tools do
        return WaffleShell.openTool({
          id: "reuse-tool", title: "Reuse", scope: "any", args,
          build(ctx) { onArgs = a => log.push(name + ":" + a.what); const d = ctx.doc().createElement("div"); d.className = "reuse-body"; d.textContent = name; return d; },
          onReuse(ctx, a) { if (a?.rebuild) return false; onArgs?.(a); },
          onClose() { log.push(name + ":closed"); },
        });
      };
      const first = await open("first", {what: "open"});
      const root = first.root;
      const second = await open("second", {what: "again"});
      const afterReuse = {log: log.slice(), same: second === first, body: root.querySelector(".reuse-body").textContent};
      // A hook that returns false cannot adapt: the surface rebuilds in place from the new spec.
      const hostBefore = root.dataset.dockHost;
      const third = await open("third", {what: "x", rebuild: true});
      const afterRebuild = {log: log.slice(), same: third === first, sameRoot: third.root === root, body: root.querySelector(".reuse-body").textContent,
        bodies: root.querySelectorAll(".reuse-body").length, host: root.dataset.dockHost === hostBefore, open: first.isOpen()};
      await open("fourth", {what: "live"});
      const afterFourth = log.slice();
      first.close();
      return {afterReuse, afterRebuild, afterFourth, closed: log.slice()};
    });
    assert.deepEqual(reuse.afterReuse, {log: ["first:again"], same: true, body: "first"}, "a reopen calls the open instance's hook with the new args");
    assert.deepEqual(reuse.afterRebuild, {log: ["first:again", "first:closed"], same: true, sameRoot: true, body: "third", bodies: 1, host: true, open: true},
      "onReuse returning false rebuilds the content in place from the new spec");
    assert.deepEqual(reuse.afterFourth, ["first:again", "first:closed", "third:live"], "after a rebuild the new instance owns the hook");
    assert.deepEqual(reuse.closed, ["first:again", "first:closed", "third:live", "third:closed"], "each instance is closed exactly once");

    // 9. A tool may close itself from its own build, and a build that throws still releases what it took.
    const early = await page.evaluate(async () => {
      const log = [];
      const h = await WaffleShell.openTool({id: "early-tool", title: "Early", build(ctx) { ctx.close(); return ctx.doc().createElement("div"); }, onClose() { log.push("closed"); }});
      let thrown = "";
      try { await WaffleShell.openTool({id: "bad-tool", title: "Bad", build() { throw Error("no board"); }, onClose() { log.push("bad closed"); }}); }
      catch (e) { thrown = e.message; }
      return {log, open: h.isOpen(), listed: WaffleToolSurface.list().filter(id => id === "early-tool" || id === "bad-tool"), nodes: document.querySelectorAll('[data-tool-surface="early-tool"], [data-tool-surface="bad-tool"]').length, thrown};
    });
    assert.deepEqual(early, {log: ["closed", "bad closed"], open: false, listed: [], nodes: 0, thrown: "no board"}, "ctx.close() in build and a throwing build both close cleanly");

    // 10. Keys typed in a tool stay in the tool: Delete on a tool button must not delete the board selection.
    const keys = await page.evaluate(() => {
      const H = WaffleNavHost, part = H.doc().items.find(i => i.kind === "part");
      H.select([part.id]);
      return {id: part.id, count: H.doc().items.length};
    });
    await page.locator('[data-tool-surface="test-tool"] .ui-tool-controls button').first().focus();
    await page.keyboard.press("Delete");
    await page.keyboard.press("Backspace");
    await frames(2);
    const afterKeys = await page.evaluate(id => ({count: WaffleNavHost.doc().items.length, still: WaffleNavHost.doc().items.some(i => i.id === id)}), keys.id);
    assert.deepEqual(afterKeys, {count: keys.count, still: true}, "Delete and Backspace pressed inside a tool do not reach the editor");

    // 11. A board tool hidden on a schematic keeps its place when a layout is applied there.
    const scoped = await page.evaluate(async () => {
      const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const H = WaffleNavHost, board = H.doc().id, sheet = H.project().documents.find(d => d.kind === "schematic").id;
      const state = () => {
        const root = document.querySelector('[data-tool-surface="test-tool"]');
        return {where: WaffleDock.panels().find(p => p.id === "test-tool")?.where || null, managed: !!root?.closest(".dock-float, .dock-group"),
          visible: !!root?.getClientRects().length, loose: !!root && ["navigator", "properties"].includes(root.parentElement?.id)};
      };
      H.selectDocument(sheet); await frame();
      const onSheet = state();
      WaffleDock.applyBuiltin("schematic"); await frame();
      const afterLayout = state();
      H.selectDocument(board); await frame();
      const back = state();
      return {onSheet, afterLayout, back};
    });
    assert.equal(scoped.onSheet.visible, false, "a board tool is hidden on a schematic");
    assert.deepEqual({where: scoped.afterLayout.where, loose: scoped.afterLayout.loose}, {where: "float", loose: false}, "applying a layout keeps the hidden tool in the layout");
    assert.deepEqual(scoped.back, {where: "float", managed: true, visible: true, loose: false}, "the tool is back in its float on the board");

    // 12. Opening another project closes every tool: they were built for the old design.
    const replaced = await page.evaluate(async () => {
      const before = WaffleToolSurface.list();
      await WaffleNavHost.replaceProject(Waffle.project("Other project", WaffleParts.catalogue), {force: true, dirty: false});
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {before, after: WaffleToolSurface.list(), nodes: document.querySelectorAll("[data-tool-surface]").length};
    });
    assert.ok(replaced.before.includes("test-tool"), "the tool was open before the project changed");
    assert.deepEqual({after: replaced.after, nodes: replaced.nodes}, {after: [], nodes: 0}, "another project closes the open tools");
    assert.deepEqual(errors, [], "zero page errors");
    console.log("browser-tool-surface: ok");
  } finally {
    await page.close();
  }
}

module.exports = testToolSurface;

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"},
    browser => testToolSurface(browser),
    error => { console.error(error); process.exitCode = 1; });
}
