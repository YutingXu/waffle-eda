"use strict";

// Panels are reached the VS Code way, with no icon rail on the right edge: dock tab headers carry
// the open panels and always end with ⋯ (the tabs that do not fit, then every panel), Window › Panels lists every
// panel with a check on the open ones, and a closed panel comes back from that menu or the command
// palette. The 1480×950 schematic strip is owned here too. Run standalone or with
// integration-browser.cjs --step browser-panels-menu.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const {ITEM, openPanelsMenu, windowPanel, panelChecked, closeTab} = require("../support/window-panels.cjs");

const APP = path.join(__dirname, "../../app");

const front = (page, id) => page.evaluate(id => {
  const panel = document.querySelector('[data-dock-panel="' + id + '"]');
  return !!panel && panel.getClientRects().length > 0 && !panel.classList.contains("dock-inactive") && !panel.hidden;
}, id);
const open = (page, id) => page.evaluate(id => !!globalThis.WaffleDock.panels().find(p => p.id === id)?.open, id);
const PCB_LIST_MODULE = "pcb-list";

async function insightsMenu(page) {
  const tabs = page.locator('#document-tabs [data-kind="schematic"]');
  await tabs.first().click();
  const tools = page.locator('.menubar details[data-menu="tools"]');
  const action = tools.locator('[data-action="insights-panel"]');
  const messages = page.locator('[data-dock-panel="messages"]');
  const list = messages.locator(".msg-grid");
  const refresh = messages.locator(".msg-head button:not([hidden])").filter({hasText:/^Check again$/});
  const panelTab = page.locator('[data-dock-tab="messages"]');
  const showsInsights = async description => {
    await messages.waitFor();
    await refresh.waitFor({state:"attached"});
    assert.equal(await panelTab.getAttribute("aria-selected"), "true", description + " activates the Messages dock tab");
    assert.equal(await messages.getByRole("tab", {name:"Problems", exact:true}).getAttribute("aria-selected"), "true");
    assert.equal(await list.evaluate(el => el === document.activeElement), true, description + " focuses the visible list");
    assert.ok(await page.evaluate(() => {
      const d = WaffleNavHost.doc();
      return d.kind === "schematic" && WaffleMessages.messages().some(m => m.group === "Insights" && m.documentId === d.id && m.insightSummary);
    }), description + " publishes the active schematic's Insights");
  };

  // Warm the ordinary panel through its Window entry. The Insights command
  // reuses it, replacing the view controls and moving focus from the menu.
  await windowPanel(page, "messages");
  await messages.waitFor();
  await tools.locator(":scope > summary").click();
  await tools.locator("#sub-tools-insights > .submenu-trigger").hover();
  await action.click();
  await showsInsights("Tools menu click");

  // Keep Messages open behind Properties, with the right dock collapsed (Properties panel, toggle-right).
  await windowPanel(page, "properties");
  await page.evaluate(() => WaffleNavHost.act("toggle-right"));
  assert.equal(await open(page, "messages"), true);
  assert.equal(await front(page, "messages"), false);
  assert.equal(await page.locator("body").evaluate(el => el.classList.contains("hide-right")), true);
  await tools.locator(":scope > summary").press("ArrowDown");
  await tools.locator("#sub-tools-insights > .submenu-trigger").press("ArrowRight");
  await action.focus();
  await page.keyboard.press("Enter");
  await showsInsights("Tools menu keyboard activation");
  assert.equal(await page.locator("body").evaluate(el => el.classList.contains("hide-right")), false);
  await windowPanel(page, "messages");
  await page.waitForFunction(() => !WaffleMessages.isOpen());
  await page.locator('#document-tabs [data-kind="pcb"]').first().click();
}

module.exports = async function panelsMenu(browser) {
  const page = await browser.newPage({viewport:{width:1280, height:800}, reducedMotion:"reduce"});
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  try {
    await page.goto(pathToFileURL(path.join(APP, "index.html")).href);
    const demo = page.locator("dialog.sp-dialog[open]").getByRole("button", {name:"Try the demo", exact:true});
    await demo.waitFor(); await demo.click();
    await page.locator("#doc-name", {hasText:"Sensor board"}).waitFor();
    await page.waitForFunction(() => !!globalThis.WaffleDock?.current?.());

    // No rail: nothing on the right edge but the Properties side bar, which reaches the window edge.
    const edge = await page.evaluate(() => {
      const bench = document.getElementById("workbench"), props = document.getElementById("properties").getBoundingClientRect();
      return {rail:document.querySelectorAll(".panel-rail, [class*=panel-rail]").length,
        columns:getComputedStyle(bench).gridTemplateColumns.split(" ").length,
        gap:Math.round(bench.getBoundingClientRect().right - props.right), right:props.right, width:innerWidth};
    });
    assert.equal(edge.rail, 0, "the panel rail is gone");
    assert.equal(edge.columns, 3, "the workbench grid is side bar, editor, properties");
    assert.equal(edge.gap, 0, "Properties reaches the right edge of the workbench");
    assert.equal(edge.right, Math.round(edge.right), "Properties ends on a whole pixel");

    await insightsMenu(page);

    // Every docked panel in Window › Panels opens, shows its check, and closes again.
    const items = await (await openPanelsMenu(page)).locator("[data-dock-target]").evaluateAll(nodes =>
      nodes.filter(n => !n.hidden && !n.disabled).map(n => ({id:n.dataset.dockTarget, label:n.textContent.trim()})));
    await page.keyboard.press("Escape"); await page.keyboard.press("Escape");
    assert.ok(items.length >= 10, "Window › Panels lists the docked panels (" + items.map(i => i.label).join(", ") + ")");
    assert.ok(items.some(item => item.id === PCB_LIST_MODULE), "Window › Panels lists PCB list");
    // A row that opens a dock panel names it, so ⋯ lists it too. The rest: a popover and a document tab.
    assert.deepEqual(await page.locator("#sub-window-panels [data-action]:not([data-dock-target])").evaluateAll(rows => rows.map(n => n.dataset.action)),
      ["selection-memory", "library-workspace"], "Window › Panels rows that open no dock panel");
    for (const {id, label} of items) {
      if (id === "projects" || id === "properties" || id === "components") continue; // the startup panels: below
      if (await open(page, id)) await windowPanel(page, id);
      assert.equal(await open(page, id), false, label + " starts closed");
      assert.equal(await panelChecked(page, id), false, label + " is unchecked while closed");
      await windowPanel(page, id);
      await page.waitForFunction(id => globalThis.WaffleDock.panels().find(p => p.id === id)?.open, id);
      if (id === PCB_LIST_MODULE) {
        await page.waitForFunction(() => globalThis.WafflePCBList?.isOpen() && !!document.querySelector('[data-dock-tab="pcb-list"]'));
        const agrees = await page.evaluate(record => {
          const tab = document.querySelector('[data-dock-tab="' + record + '"]');
          const panelForTab = () => WaffleDock.panels().find(panel => panel.id === tab.dataset.dockTab);
          if (panelForTab()?.id !== record || !WafflePCBList.isOpen()) return false;
          try {
            tab.dataset.dockTab = "board-list";
            return !panelForTab();
          } finally { tab.dataset.dockTab = record; }
        }, PCB_LIST_MODULE);
        assert.ok(agrees, "PCB list tab key matches its module record and a wrong key fails to resolve");
      }
      assert.ok(await front(page, id), label + " opens in front");
      if (id === "library" || id === "nets")
        assert.equal(await page.locator("dialog[open]").count(), 0, label + " opens without a dialog");
      assert.equal(await panelChecked(page, id), true, label + " is checked while open");
      await windowPanel(page, id);
      await page.waitForFunction(id => !globalThis.WaffleDock.panels().find(p => p.id === id)?.open, id);
      if (id === PCB_LIST_MODULE) await page.waitForFunction(() => !globalThis.WafflePCBList.isOpen());
      assert.equal(await panelChecked(page, id), false, label + " is unchecked once closed");
    }

    // The startup panels close like every other panel (2026-12-01): from Window › Panels, their tab's × and Delete on
    // their tab. A side bar left with nothing open folds away; Window › Panels and the Projects panel / Properties
    // panel commands open them again where they were, and the layout remembers which are closed.
    const isOpen = id => page.evaluate(id => !!WaffleDock.panels().find(p => p.id === id)?.open, id);
    const closed = (id, want = true) => page.waitForFunction(([id, want]) => !WaffleDock.panels().find(p => p.id === id)?.open === want, [id, want]);
    const side = () => page.evaluate(() => ({right:Math.round(document.getElementById("properties").getBoundingClientRect().width),
      left:Math.round(document.getElementById("navigator").getBoundingClientRect().width),
      emptyRight:document.body.classList.contains("dock-empty-right"), emptyLeft:document.body.classList.contains("dock-empty-left"),
      hideRight:document.body.classList.contains("hide-right"), editor:Math.round(document.getElementById("editor-area").getBoundingClientRect().width),
      focus:document.activeElement?.id || document.activeElement?.localName}));
    const savedClosed = () => page.waitForTimeout(250).then(() => page.evaluate(() => WafflePref.get("workbench.layout")?.closed || []));
    await windowPanel(page, "components");
    assert.ok(await front(page, "components"), "Components comes to the front");
    assert.equal(await page.locator("dialog[open]").count(), 0, "Components opens without a dialog");
    assert.equal(await panelChecked(page, "components"), true, "Components is checked in front");
    assert.equal(await panelChecked(page, "properties"), true, "Properties behind a tab is open, so it is checked");
    await windowPanel(page, "components");
    await closed("components");
    assert.ok(await front(page, "properties"), "Window › Panels closes Components in front; Properties takes the group");
    assert.equal(await panelChecked(page, "components"), false, "a closed Components is unchecked");
    assert.deepEqual(await savedClosed(), ["components"], "the layout remembers that Components is closed");
    await windowPanel(page, "components");
    await closed("components", false);
    assert.ok(await front(page, "components"), "Window › Panels reopens Components in its group");
    assert.deepEqual(await savedClosed(), [], "and the layout forgets it was closed");
    await closeTab(page, "components");
    await closed("components");
    await page.locator('[data-dock-tab="properties"]').focus();
    await page.keyboard.press("Delete");
    await closed("properties");
    await page.waitForFunction(() => document.body.classList.contains("dock-empty-right"));
    await page.waitForFunction(() => document.activeElement !== document.body, null, {timeout:2000}).catch(() => {});
    const folded = await side();
    assert.equal(folded.right, 0, "closing every panel on the right folds its side bar: " + JSON.stringify(folded));
    assert.equal(folded.focus, "canvas", "the keyboard goes back to the editor");
    assert.ok(folded.hideRight, "the emptied side bar also counts as collapsed, so the commands that show Properties (F2, Show in Properties) open it again");
    await page.evaluate(() => WaffleNavHost.act("toggle-right"));
    await closed("properties", false);
    assert.ok(await front(page, "properties"), "the Properties panel command reopens a closed Properties");
    const unfolded = await side();
    assert.ok(unfolded.right > 0 && !unfolded.emptyRight && !unfolded.hideRight && unfolded.editor < folded.editor, "the right side bar comes back: " + JSON.stringify(unfolded));
    await windowPanel(page, "components");
    await closed("components", false);
    // Projects: its tab's × closes it, and Window › Panels › Projects and the Projects panel command reopen it.
    assert.equal(await panelChecked(page, "projects"), true, "Projects is checked while open");
    await closeTab(page, "projects");
    await closed("projects");
    const noLeft = await side();
    assert.ok(noLeft.emptyLeft && noLeft.left === 0, "closing Projects alone on the left folds that side bar: " + JSON.stringify(noLeft));
    assert.equal(await panelChecked(page, "projects"), false, "a closed Projects is unchecked");
    await windowPanel(page, "projects");
    await closed("projects", false);
    assert.ok(await front(page, "projects") && (await side()).left > 0, "Window › Panels reopens Projects");
    await windowPanel(page, "projects");
    await closed("projects");
    await page.evaluate(() => WaffleNavHost.act("toggle-left"));
    await closed("projects", false);
    assert.ok(await isOpen("projects") && (await side()).left > 0, "the Projects panel command reopens a closed Projects");
    assert.deepEqual(await savedClosed(), [], "nothing is left closed");

    // Every command that needs Properties shows it through one helper (WaffleWorkbench.revealPanel → WaffleDock.reveal):
    // closed while Components keeps the right side bar open, F2 rename and the Properties context-menu item bring it
    // back to the front. Properties panel (toggle-right) keeps its meaning: an open side bar folds, and unfolding a
    // side bar whose Properties is closed opens Properties with it.
    const closeProperties = async () => {
      await page.locator('[data-dock-tab="properties"]').focus();
      await page.keyboard.press("Delete");
      await closed("properties");
      const st = await side();
      assert.ok(st.right > 0 && !st.hideRight && await front(page, "components"), "Components keeps the right side bar open: " + JSON.stringify(st));
      await page.waitForFunction(() => document.activeElement?.matches('[data-dock-tab="components"]')); // closed with a key, the next tab has the keyboard
    };
    await page.locator('#document-tabs [data-kind="pcb"]').first().click();
    await closeProperties();
    await page.evaluate(() => WaffleNavHost.act("toggle-right"));
    assert.ok((await side()).hideRight && !await isOpen("properties"), "Properties panel folds an open side bar, even with Properties closed");
    await page.evaluate(() => WaffleNavHost.act("toggle-right"));
    await closed("properties", false);
    assert.ok(await front(page, "properties") && !(await side()).hideRight, "unfolding the side bar opens the closed Properties in front");
    await closeProperties();
    const part = await page.evaluate(() => {const h = WaffleNavHost, p = h.doc().items.find(i => i.kind === "part" && i.ref === "R1"); h.select([p.id], p.id); return p.id;});
    await page.locator("#canvas").focus();
    await page.keyboard.press("F2");
    await closed("properties", false);
    await page.waitForFunction(() => document.activeElement?.closest?.("#inspector") && document.activeElement.matches("input"));
    assert.ok(await front(page, "properties"), "F2 rename reopens Properties in front and focuses its field");
    await page.keyboard.press("Escape");
    await closeProperties();
    const at = await page.evaluate(id => {
      const h = WaffleNavHost, p = h.doc().items.find(i => i.id === id), r = h.canvas().getBoundingClientRect(), [x, y] = h.view().worldToScreen([p.x, p.y]);
      return {x:r.left + x, y:r.top + y};
    }, part);
    await page.mouse.click(at.x, at.y, {button:"right"});
    await page.locator(".nav-menu [role^=menuitem]").filter({hasText:/^Properties/}).first().click();
    await closed("properties", false);
    assert.ok(await front(page, "properties") && !(await side()).hideRight, "the Properties context-menu item reopens Properties in front");

    // Tabs at rest are their label and 12 px each side (2026-12-01): the × takes no room, showing over the label's end
    // on hover and on the selected tab, so neither hover nor selection changes a width. Short of room, tabs shrink to an
    // ellipsis (56 px at least, the full name as a tooltip), then the last ones leave for the counted overflow button.
    for (const id of ["nets", "messages", "pcb-list", "library", "scripting"]) if (!await open(page, id)) await windowPanel(page, id);
    const settle = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    const stripState = () => page.evaluate(() => {
      const s = document.querySelector('[data-dock-group^="right:"] .dock-tabs'), box = s.getBoundingClientRect();
      const end = s.querySelector(".dock-tab-overflow"), button = s.querySelector(".dock-tab-more"), b = button.getBoundingClientRect();
      const over = s.querySelector(".dock-tab-hidden-button");
      const tabs = [...s.querySelectorAll("[data-dock-tab]")], shown = tabs.filter(t => t.getClientRects().length);
      const font = node => parseFloat(getComputedStyle(node).fontSize);
      const cut = t => {const n = t.querySelector(".dock-tab-label"); return !!n && n.scrollWidth > n.clientWidth + .5;};
      return {width:Math.round(box.width), ends:Math.ceil(box.right - end.getBoundingClientRect().left), size:[b.width, b.height], radius:getComputedStyle(button).borderRadius,
        inside:b.left >= box.left && b.right <= box.right + .5,
        overflow:over.hidden ? 0 : +over.querySelector(".ui-overflow-n").textContent, overLabel:over.getAttribute("aria-label"),
        overInside:over.hidden || over.getBoundingClientRect().right <= b.left + .5,
        outside:shown.filter(t => t.parentElement.getBoundingClientRect().right > end.getBoundingClientRect().left + .5).map(t => t.dataset.dockTab),
        cut:shown.filter(cut).map(t => t.dataset.dockTab), untipped:shown.filter(t => cut(t) && WaffleTooltip.text(t) !== t.textContent).map(t => t.dataset.dockTab),
        widths:Object.fromEntries(shown.map(t => [t.dataset.dockTab, Math.round(t.parentElement.getBoundingClientRect().width)])),
        least:Math.ceil(parseFloat(getComputedStyle(tabs[0]).getPropertyValue("--dock-tab-min"))),
        natural:Object.fromEntries(tabs.map(t => [t.dataset.dockTab, Math.ceil(t.querySelector(".dock-tab-label").scrollWidth + 24)])),
        active:tabs.find(t => t.getAttribute("aria-selected") === "true")?.dataset.dockTab,
        shown:shown.map(t => t.dataset.dockTab), hidden:tabs.filter(t => !t.getClientRects().length).map(t => t.dataset.dockTab),
        tabH:shown.length ? Math.min(...shown.map(t => t.getBoundingClientRect().height)) : 0,
        tabFont:shown.length ? Math.min(...shown.map(font)) : 0,
        docFont:font(document.querySelector(".document-tab")),
        rail:document.querySelectorAll(".panel-rail").length,
        edge:Math.round(innerWidth - document.getElementById("properties").getBoundingClientRect().right),
        fits:s.scrollWidth <= s.clientWidth};
    });
    // 1480×950 schematic: three tabs fit beside ⋯ at their full width; a fourth makes them shrink, none hidden.
    await page.locator('#document-tabs [data-kind="schematic"]').first().click();
    await page.setViewportSize({width:1480, height:950});
    if (await page.evaluate(() => document.body.classList.contains("hide-right"))) await windowPanel(page, "properties");
    const wantOpen = async (id, want) => {
      for (let n = 0; n < 3 && (await open(page, id)) !== want; n++) await windowPanel(page, id);
      assert.equal(await open(page, id), want, id + (want ? " opens" : " closes") + " for the schematic strip");
    };
    const rightOpen = await page.evaluate(() => WaffleDock.panels().filter(p => p.open && p.where === "right").map(p => p.id));
    for (const id of rightOpen) if (!["properties", "components", "library"].includes(id)) await wantOpen(id, false);
    for (const id of ["library", "components", "properties"]) await wantOpen(id, true);
    await settle();
    let sch = await stripState();
    assert.ok(sch.tabH >= 28 && sch.tabFont >= sch.docFont && sch.fits && !sch.rail && !sch.edge,
      "schematic three-tab strip is usable at 1480×950: " + JSON.stringify(sch));
    assert.deepEqual([sch.cut, sch.hidden, sch.overflow], [[], [], 0], "all three schematic tabs show full labels");
    assert.ok(sch.shown.every(id => Math.abs(sch.widths[id] - sch.natural[id]) <= 1), "tabs are as wide as their labels in any font: the × takes no room " + JSON.stringify(sch));
    // Hover and selection change no width.
    const rest = sch.widths;
    const libraryTab = page.locator('[data-dock-tab="library"]');
    await page.locator('[data-dock-tab="components"]').hover();
    assert.deepEqual((await stripState()).widths, rest, "hovering a tab changes no width");
    assert.equal(await page.locator('[data-dock-close="components"]').evaluate(x => getComputedStyle(x).opacity), "1", "hover shows the tab's ×");
    await libraryTab.click(); await page.mouse.move(600, 500); await settle();
    assert.deepEqual((await stripState()).widths, rest, "selecting a tab changes no width");
    // The × shows only on hover and keyboard focus, the selected tab's too: at rest every label reads whole.
    const closeState = id => page.evaluate(id => {
      const w = document.querySelector('[data-tab-for="' + id + '"]'), x = w.querySelector(".dock-tab-close"), xr = x.getBoundingClientRect(), r = w.getBoundingClientRect();
      const label = w.querySelector(".dock-tab-label"), range = document.createRange(); range.selectNodeContents(label);
      const text = range.getBoundingClientRect(), glyph = getComputedStyle(x, "::before");
      // At rest the × is transparent but stays in the tab order and the accessibility tree.
      return {shown:getComputedStyle(x).opacity === "1" && getComputedStyle(x).visibility === "visible", mask:getComputedStyle(label).maskImage !== "none", inside:xr.left >= r.left && xr.right <= r.right,
        // The glyph box is centred in its flex button: its centre line against the label's text box (half a pixel off
        // where the font's line is an even number of pixels and the button's an odd one, as with Linux's font).
        centred:Math.abs((xr.top + xr.bottom) / 2 - (text.top + text.bottom) / 2) <= .5, glyph:parseFloat(glyph.height)};
    }, id);
    assert.deepEqual(await closeState("library"), {shown:false, mask:false, inside:true, centred:true, glyph:14}, "the selected tab shows no × at rest");
    await libraryTab.hover();
    let lib = await closeState("library");
    assert.ok(lib.shown && lib.mask && lib.inside && lib.centred, "hover shows the ×, on the label's centre line, over its faded end: " + JSON.stringify(lib));
    await page.mouse.move(600, 500);
    await page.keyboard.press("Shift"); await libraryTab.focus();
    lib = await closeState("library");
    assert.ok(lib.shown && lib.mask, "keyboard focus shows the ×: " + JSON.stringify(lib));
    await page.locator("#canvas").focus();
    assert.equal((await closeState("properties")).shown, false, "a tab at rest shows none");
    await wantOpen("nets", true);
    await settle();
    const wide = await page.evaluate(() => WaffleDock.current().sizes.right ?? null), setRight = right => page.evaluate(right => WaffleDock.apply({...WaffleDock.current(), open:undefined, sizes:{...WaffleDock.current().sizes, right}}, {quiet:true}), right);
    sch = await stripState();
    // A wider font's four labels (Linux) can need more than the dock's own width: it gets what the labels alone lack (natural is a whole pixel, at most 1 short).
    if (sch.cut.length) {
      const lack = sch.shown.reduce((sum, id) => sum + Math.max(0, sch.natural[id] + 1 - sch.widths[id]), 0);
      await setRight(sch.width + lack); await settle(); sch = await stripState();
    }
    assert.ok(sch.fits && !sch.hidden.length && !sch.overflow && !sch.cut.length, "a fourth schematic tab fits too, as no tab reserves room for its ×: " + JSON.stringify(sch));
    // A narrower dock: the tabs shrink, none hidden, each label ending in an ellipsis at its minimum or more.
    const spare = sch.shown.reduce((sum, id) => sum + Math.max(0, sch.widths[id] - sch.least), 0); // what the tabs can give up in this font
    await setRight(sch.ends + Object.values(sch.widths).reduce((a, b) => a + b, 0) - Math.round(spare / 2));
    await settle();
    sch = await stripState();
    assert.ok(sch.fits && sch.shown.includes(sch.active) && !sch.hidden.length && !sch.overflow && !sch.outside.length && sch.cut.length > 0,
      "short of room, the tabs shrink before any leaves: " + JSON.stringify(sch));
    assert.ok(Object.entries(sch.widths).every(([id, w]) => w >= Math.min(sch.least, sch.natural[id])), "each keeps its minimum, about eight characters: " + JSON.stringify(sch));
    assert.deepEqual(sch.untipped, [], "a label cut short shows its full name as its tooltip");
    await page.evaluate(right => {const L = WaffleDock.current(); if (right == null) delete L.sizes.right; else L.sizes.right = right; delete L.open; WaffleDock.apply(L, {quiet:true});}, wide);
    await page.locator('#document-tabs [data-kind="pcb"]').first().click();
    for (const id of ["nets", "pcb-list"]) if (!await open(page, id)) await windowPanel(page, id);
    await settle();
    // A hidden × takes no pointer: at rest every tab's centre is the tab, and on touch (where only the selected tab
    // shows its ×) every other tab's centre is too, so the first tap selects it. A tight tab is one whose ×, where it
    // is drawn, would cover the tab's centre or leave its label less room than the × itself (PCB list's "List",
    // #528); dock.js marks it data-tight. It shows no × unless it is the selected tab under a pointer, so a click
    // anywhere on it selects it, and on touch it never shows one: Window › Panels or Delete closes it there.
    const centres = () => page.evaluate(() => [...document.querySelectorAll('[data-dock-group^="right:"] .dock-tab')].filter(t => t.getClientRects().length).map(t => {
      const r = t.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2, hit = document.elementFromPoint(x, y);
      const w = t.parentElement, close = w.querySelector(".dock-tab-close"), c = close.getBoundingClientRect(), l = t.querySelector(".dock-tab-label").getBoundingClientRect();
      return {id:t.dataset.dockTab, width:Math.round(r.width), selected:t.getAttribute("aria-selected") === "true", x, y, hit:hit === t || t.contains(hit) ? "tab" : hit?.className,
        tight:c.left <= x || c.left - l.left < c.width, marked:w.hasAttribute("data-tight"),
        close:getComputedStyle(close).visibility === "visible" && getComputedStyle(close).opacity === "1"};
    }));
    const notTab = list => list.filter(t => t.hit !== "tab");
    const tab = (list, id) => list.find(t => t.id === id);
    const roomy = await page.evaluate(() => WaffleDock.current().sizes.right ?? null); // room for every tab
    await page.evaluate(() => WaffleDock.apply({...WaffleDock.current(), open:undefined, sizes:{...WaffleDock.current().sizes, right:560}}, {quiet:true}));
    await page.evaluate(() => WaffleDock.reveal("nets")); await settle();
    const tabs = await centres();
    const short = tab(tabs, PCB_LIST_MODULE);
    assert.ok(short && short.tight && !short.selected, "PCB list's tab shows, tight, behind Nets: " + JSON.stringify(tabs));
    assert.ok(tabs.some(t => !t.tight), "the strip has tabs of ordinary width too: " + JSON.stringify(tabs));
    assert.deepEqual(tabs.filter(t => t.tight !== t.marked).map(t => t.id), [], "data-tight marks exactly the tight tabs: " + JSON.stringify(tabs));
    assert.deepEqual(notTab(tabs), [], "at rest, every tab's centre is the tab");
    for (const t of tabs.filter(t => !(t.tight && t.selected))) {
      await page.mouse.move(t.x, t.y);
      const now = tab(await centres(), t.id);
      assert.equal(now.hit, "tab", "on hover, " + t.id + "'s centre is the tab");
      assert.equal(now.close, !t.tight, "on hover, " + t.id + (t.tight ? " (tight, not selected) shows no ×" : " shows its ×"));
    }
    // A click on the centre of the tight tab selects it, straight away or after a rest on it; it never closes it.
    for (const rest of [0, 300]) {
      await page.mouse.move(600, 500);
      await page.evaluate(() => WaffleDock.reveal("nets")); await settle();
      const t = tab(await centres(), PCB_LIST_MODULE);
      await page.mouse.move(t.x, t.y); await page.waitForTimeout(rest);
      await page.mouse.down(); await page.mouse.up(); await settle();
      const after = tab(await centres(), PCB_LIST_MODULE);
      assert.ok(await open(page, PCB_LIST_MODULE) && after?.selected, "a click on the tight tab's centre" + (rest ? " after a hover" : "") + " selects it: " + JSON.stringify(after));
    }
    // A double-click on it while another tab is selected selects it too: the second click lands where the ×
    // has just appeared, and is still for the tab.
    await page.mouse.move(600, 500);
    await page.evaluate(() => WaffleDock.reveal("nets")); await settle();
    const twice = tab(await centres(), PCB_LIST_MODULE);
    await page.mouse.dblclick(twice.x, twice.y); await settle();
    assert.ok(await open(page, PCB_LIST_MODULE) && tab(await centres(), PCB_LIST_MODULE)?.selected, "a double-click on the tight tab's centre selects it and leaves it open");
    // Selected, the tight tab shows its × on hover, and that × closes it.
    let selectedShort = tab(await centres(), PCB_LIST_MODULE);
    assert.ok(selectedShort.close, "hover shows the selected tight tab's ×");
    await page.locator('[data-dock-close="' + PCB_LIST_MODULE + '"]').click();
    await page.waitForFunction(id => !globalThis.WaffleDock.panels().find(p => p.id === id)?.open, PCB_LIST_MODULE);
    const reopenShort = async () => {
      await windowPanel(page, PCB_LIST_MODULE);
      await page.waitForFunction(id => !!globalThis.WaffleDock.panels().find(p => p.id === id)?.open, PCB_LIST_MODULE);
      await page.mouse.move(600, 500); await settle();
    };
    await reopenShort();
    // From the keyboard, Delete on the focused tight tab closes it.
    await page.locator('[data-dock-tab="' + PCB_LIST_MODULE + '"]').focus(); await page.keyboard.press("Delete");
    await page.waitForFunction(id => !globalThis.WaffleDock.panels().find(p => p.id === id)?.open, PCB_LIST_MODULE);
    await reopenShort();
    // On touch the tight tab shows no ×, selected or not: a second tap on its centre is for the tab. A tab of
    // ordinary width still shows its × when selected.
    await page.evaluate(() => { document.documentElement.dataset.pointer = "touch"; });
    selectedShort = tab(await centres(), PCB_LIST_MODULE);
    assert.ok(selectedShort.selected && !selectedShort.close && selectedShort.hit === "tab", "on touch, the selected tight tab shows no × and its centre is the tab: " + JSON.stringify(selectedShort));
    await page.evaluate(() => WaffleDock.reveal("nets")); await settle();
    assert.deepEqual(notTab((await centres()).filter(t => !t.selected || t.tight)), [], "on touch, every tab but a selected ordinary one has its centre free");
    const roomyTab = (await centres()).find(t => !t.tight);
    await page.evaluate(id => WaffleDock.reveal(id), roomyTab.id); await settle();
    assert.ok(tab(await centres(), roomyTab.id).close, "on touch, a selected tab of ordinary width shows its ×");
    await page.evaluate(() => { delete document.documentElement.dataset.pointer; });
    await page.evaluate(right => {const L = WaffleDock.current(); if (right == null) delete L.sizes.right; else L.sizes.right = right; delete L.open; WaffleDock.apply(L, {quiet:true});}, roomy);
    for (const id of ["messages", "library", "scripting"]) if (!await open(page, id)) await windowPanel(page, id);
    await settle();
    // Nets in front: narrow docks run out of room at the minimum width, and the counted overflow button takes the rest.
    await page.evaluate(() => WaffleDock.reveal("nets"));
    for (const width of [900, 700]) {
      await page.setViewportSize({width, height:800}); await settle();
      const st = await stripState();
      assert.ok(st.inside, width + " px: the ⋯ button ends the tab header (" + st.width + " px dock)");
      assert.deepEqual(st.size, [24, 24], "the ⋯ button is a 24 px control");
      assert.equal(st.radius, "6px", "the ⋯ button has the control radius");
      assert.ok(st.hidden.length > 0 && st.overflow === st.hidden.length && st.overInside, width + " px: the counted overflow button says how many tabs left: " + JSON.stringify(st));
      assert.equal(st.overLabel, st.hidden.length + " more tab" + (st.hidden.length === 1 ? "" : "s") + ", right side bar");
      assert.deepEqual(st.outside, [], width + " px: no tab runs under the strip's end");
      assert.ok(Object.entries(st.widths).every(([id, w]) => w >= Math.min(st.least, st.natural[id])), width + " px: shown tabs keep their minimum: " + JSON.stringify(st));
      assert.ok(st.shown.includes(st.active), width + " px: the active tab always shows");
    }
    // The active tab takes the last slot when it would fall off the end.
    await page.setViewportSize({width:900, height:800}); await settle();
    let st = await stripState();
    const last = st.hidden.at(-1);
    await page.evaluate(id => WaffleDock.reveal(id), last); await settle();
    st = await stripState();
    assert.ok(st.shown.includes(last) && st.shown.at(-1) === last, "an active tab past the end shows in the last slot");
    const more = page.locator('[data-dock-group^="right:"] .dock-tab-more');
    const menu = page.locator(".nav-menu[role=menu]").filter({has:page.locator("[role^=menuitem]")}).last();
    const rows = () => menu.locator(":scope > :is(hr, [role^=menuitem])").evaluateAll(nodes => nodes.map(n => n.localName === "hr" ? "-" :
      n.textContent.trim() + (n.getAttribute("aria-checked") === "true" ? " ✓" : "")));
    const panelList = () => page.evaluate(() => {
      const ids = [...new Set(["projects", ...[...document.querySelectorAll("#sub-window-panels [data-dock-target]:not([hidden])")].map(b => b.dataset.dockTarget)])];
      return ids.map(id => {const p = WaffleDock.panels().find(p => p.id === id) || WaffleDock.KNOWN.find(p => p.id === id); return p.title + (p.open ? " ✓" : "");});
    });
    // The counted overflow button lists the hidden tabs; ⋯ lists only the panels.
    const titles = await page.evaluate(ids => ids.map(id => globalThis.WaffleDock.panels().find(p => p.id === id).title), st.hidden);
    await page.locator('[data-dock-group^="right:"] .dock-tab-hidden-button').click();
    await menu.waitFor();
    assert.deepEqual(await rows(), titles, "the counted overflow button lists the hidden tabs, in strip order");
    const pick = st.hidden[0];
    await menu.getByRole("menuitem", {name:titles[0], exact:true}).first().click();
    await page.waitForFunction(id => document.querySelector('[data-dock-tab="' + id + '"]')?.getAttribute("aria-selected") === "true", pick);
    await settle();
    assert.ok(await front(page, pick), titles[0] + " comes to the front from the overflow list");
    st = await stripState();
    assert.ok(st.shown.includes(pick), "the chosen tab shows in the strip");
    await more.click();
    await menu.waitFor();
    assert.deepEqual(await rows(), await panelList(), "⋯ lists every panel, checked when open, and no hidden tabs");
    await page.keyboard.press("Escape");
    await page.setViewportSize({width:1600, height:800});
    // A panel behind a tab comes to the front first; choosing it again closes it.
    for (const id of ["messages", "pcb-list", "library", "scripting"]) for (let n = 0; n < 2 && await open(page, id); n++) await windowPanel(page, id);
    await page.waitForFunction(() => !document.querySelector('[data-dock-group^="right:"] .dock-tab-hidden'));

    // ⋯ is always at the end of a tab strip, overflow or not: the panel list for this dock group.
    const moreFace = await more.evaluate(b => {
      const strip = b.closest(".dock-tabs"), r = b.getBoundingClientRect(), s = strip.getBoundingClientRect();
      return {shown:!!b.getClientRects().length && !b.closest("[hidden]"), label:b.getAttribute("aria-label"), tip:b.dataset.tooltipLabel,
        popup:b.getAttribute("aria-haspopup"), tab:b.tabIndex, end:Math.round(s.right - r.right), whole:[r.left, r.top, r.width, r.height].every(Number.isInteger)};
    });
    assert.deepEqual(moreFace, {shown:true, label:"More panels, right side bar", tip:"More panels", popup:"menu", tab:0, end:4, whole:true}, "⋯ stays at the strip's end without overflow");
    // A closed panel chosen from ⋯ opens as a tab of this group; an open panel elsewhere comes to the front where it is.
    if (await open(page, "comments")) await windowPanel(page, "comments");
    const groupOf = id => page.evaluate(id => document.querySelector('[data-dock-panel="' + id + '"]')?.closest(".dock-group")?.dataset.dockGroup, id);
    const rightGroup = await more.evaluate(b => b.closest(".dock-group").dataset.dockGroup);
    await more.click();
    await menu.waitFor();
    assert.deepEqual(await rows(), await panelList(), "no hidden tabs: the menu is the panel list alone, with no separator");
    assert.ok(!(await rows()).includes("Comments ✓") && (await rows()).includes("Comments"), "a closed panel is unchecked");
    await menu.getByRole("menuitemcheckbox", {name:"Comments", exact:true}).click();
    await page.waitForFunction(() => WaffleDock.panels().find(p => p.id === "comments")?.open);
    assert.equal(await groupOf("comments"), rightGroup, "a closed panel opens in the ⋯ button's dock group");
    assert.ok(await front(page, "comments"), "and comes to the front there");
    const projectsGroup = await groupOf("projects");
    await more.click();
    await menu.waitFor();
    assert.ok((await rows()).includes("Projects ✓") && (await rows()).includes("Comments ✓"), "open panels are checked");
    await menu.getByRole("menuitemcheckbox", {name:"Projects", exact:true}).click();
    assert.equal(await groupOf("projects"), projectsGroup, "an open panel in another dock stays where it is");
    assert.ok(await front(page, "projects"), "and comes to the front");
    await windowPanel(page, "comments");
    await page.waitForFunction(() => !WaffleDock.panels().find(p => p.id === "comments")?.open);

    // Checkable menus keep a check gutter: labels start at the same x whether or not the row is checked.
    const sub = await openPanelsMenu(page);
    const barRows = await sub.locator("[data-dock-target], [data-action=toggle-left]").evaluateAll(nodes => nodes.filter(n => n.getClientRects().length).map(n => {
      const range = document.createRange(); range.selectNodeContents(n.firstChild?.nodeType === 3 ? n : n.querySelector("span") || n);
      const r = range.getClientRects()[0];
      return {checked:n.getAttribute("aria-checked") === "true", x:Math.round(r.left - n.getBoundingClientRect().left)};
    }));
    await page.keyboard.press("Escape"); await page.keyboard.press("Escape");
    assert.ok(barRows.some(r => r.checked) && barRows.some(r => !r.checked), "Window › Panels has checked and unchecked rows");
    assert.equal(new Set(barRows.map(r => r.x)).size, 1, "Window › Panels labels share one x: " + JSON.stringify(barRows));
    const dropRows = await page.evaluate(async () => {
      const menu = await WaffleLazy.need("WaffleContextMenu"), trigger = document.querySelector("#collab-share");
      menu.dropdown(trigger, [{label:"Checked", enabled:true, checked:true, run(){}}, {label:"Unchecked", enabled:true, checked:false, run(){}},
        {label:"Radio on", enabled:true, checked:true, radio:true, run(){}}, {label:"Radio off", enabled:true, checked:false, radio:true, run(){}}]);
      await new Promise(r => requestAnimationFrame(r));
      const rows = [...document.querySelectorAll(".nav-menu [role^=menuitem]")].filter(n => n.getClientRects().length);
      const out = rows.map(n => ({label:n.textContent.trim(), checked:n.getAttribute("aria-checked"), x:Math.round(n.querySelector("span").getBoundingClientRect().left - n.getBoundingClientRect().left),
        check:getComputedStyle(n, "::before").left}));
      menu.close(false);
      return out;
    });
    assert.equal(new Set(dropRows.map(r => r.x)).size, 1, "shared dropdown labels share one x: " + JSON.stringify(dropRows));
    assert.equal(dropRows[0].x, barRows[0].x, "the shared dropdown's check gutter matches the menu bar's");
    assert.ok(dropRows.filter(r => r.checked === "true").every(r => r.check === "7px"), "the check sits in the gutter, as in the menu bar");

    // A closed panel comes back: closed from its tab, reopened from Window › Panels and the palette.
    await closeTab(page, "nets");
    await page.waitForFunction(() => !globalThis.WaffleDock.panels().find(p => p.id === "nets")?.open);
    assert.equal(await panelChecked(page, "nets"), false, "Nets is unchecked once its tab closes");
    await windowPanel(page, "nets");
    await page.waitForFunction(() => globalThis.WaffleDock.panels().find(p => p.id === "nets")?.open);
    assert.ok(await front(page, "nets"), "Window › Panels reopens a closed panel");
    await closeTab(page, "nets");
    await page.waitForFunction(() => !globalThis.WaffleDock.panels().find(p => p.id === "nets")?.open);
    await page.locator('.work-menu[data-menu="view"] > summary').click(); await page.locator('.work-menu[data-menu="view"] [data-action="search"]').click();
    const input = page.locator("#palette").getByRole("combobox");
    await input.fill(">Nets panel");
    await page.locator("#palette").getByRole("option").filter({hasText:"Nets"}).first().click();
    await page.waitForFunction(() => globalThis.WaffleDock.panels().find(p => p.id === "nets")?.open);
    assert.ok(await front(page, "nets"), "the command palette reopens a closed panel");
    await page.locator('.work-menu[data-menu="view"] > summary').click(); await page.locator('.work-menu[data-menu="view"] [data-action="search"]').click();
    await input.fill(">Components panel");
    await page.locator("#palette").getByRole("option").filter({hasText:"Components"}).first().click();
    await page.waitForFunction(() => {const p = document.querySelector('[data-dock-panel="components"]'); return p && !p.classList.contains("dock-inactive");});

    // The menu item for each panel carries the check role (no aria-expanded on a menu item).
    const roles = await page.locator(ITEM("nets")).evaluate(n => [n.getAttribute("role"), n.hasAttribute("aria-expanded")]);
    assert.deepEqual(roles, ["menuitemcheckbox", false], "Panels items are check items");

    // Selection Memory and View Configuration belong to the active pane (WafflePaneHost.adoptFloats): they follow it
    // when another pane becomes active and when their pane closes, stay open with their menu check, and one press
    // closes them. The closed pane's stage is let go: no ResizeObserver still watches it.
    await page.evaluate(() => {
      const held = new Map(), P = ResizeObserver.prototype, {observe, unobserve, disconnect} = P;
      P.observe = function (t, ...rest) { (held.get(this) || held.set(this, new Set()).get(this)).add(t); return observe.call(this, t, ...rest); };
      P.unobserve = function (t) { held.get(this)?.delete(t); return unobserve.call(this, t); };
      P.disconnect = function () { held.delete(this); return disconnect.call(this); };
      globalThis.__heldStages = () => [...held.values()].flatMap(s => [...s]).filter(n => n.classList?.contains("split-pane") && !n.isConnected).length;
    });
    const act = a => page.evaluate(async a => { const n = WaffleLazy.forAction(a, document.body.dataset.kind); if (n) await WaffleLazy.need(n); WaffleNavHost.act(a); }, a);
    // The board in both panes (View Configuration is a board card), the second one active.
    for (const card of [{action:"selection-memory", api:"WaffleSelectionMemory", sel:".selection-memory-card", check:true},
      {action:"view-config", api:"WaffleViewConfig", sel:".vc-panel"}]) {
      await page.locator('#document-tabs [data-kind="pcb"]').first().click(); await settle();
      await page.evaluate(() => WaffleNavHost.openSplit("right", WaffleNavHost.doc().id)); await settle();
      if (await page.evaluate(() => document.querySelector(".split-pane.is-active")?.id) !== "canvas-stage-2") await act("focus-pane-other");
      assert.equal(await page.evaluate(() => document.body.dataset.kind), "pcb", "the second pane shows the board");
      await act(card.action);
      await page.waitForFunction(api => globalThis[api]?.isOpen?.(), card.api); await settle();
      const where = () => page.evaluate(({api, sel}) => {
        const n = document.querySelector(sel), item = document.querySelector('#sub-window-panels [data-action="selection-memory"]');
        return {stage:n?.parentElement?.id || n?.parentElement?.tagName, active:document.querySelector(".split-pane.is-active")?.id || "canvas-stage",
          open:globalThis[api].isOpen(), checked:item?.getAttribute("aria-checked")};
      }, card);
      let at = await where();
      assert.ok(at.open && at.stage === "canvas-stage-2" && at.active === "canvas-stage-2", card.action + " opens in the second pane's stage: " + JSON.stringify(at));
      await act("focus-pane-other"); await settle();
      at = await where();
      assert.ok(at.open && at.stage === "canvas-stage" && at.active === "canvas-stage", card.action + " follows the active pane: " + JSON.stringify(at));
      await act("focus-pane-other"); await settle();
      assert.equal((await where()).stage, "canvas-stage-2", card.action + " follows the active pane back");
      await act("split-close"); await settle();
      at = await where();
      assert.ok(at.open && at.stage === "canvas-stage", card.action + " stays open in the remaining pane when its pane closes: " + JSON.stringify(at));
      if (card.check) assert.equal(at.checked, "true", card.action + " keeps its Window › Panels check");
      await act(card.action); await settle();
      at = await where();
      assert.ok(!at.open, card.action + " closes with one press: " + JSON.stringify(at));
      if (card.check) assert.equal(at.checked, "false", card.action + " drops its check");
      assert.equal(await page.evaluate(() => __heldStages()), 0, "no ResizeObserver still watches a closed pane's stage");
    }

    assert.deepEqual(errors, [], "no page errors");
    console.log("PASS panels menu: no rail; Window › Panels opens, checks and closes every panel; 1480×950 schematic strip; narrow docks list hidden tabs; closed panels come back");
  } finally { await page.close(); }
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => {
      const executablePath = process.env.CHROME;
      return executablePath ? {executablePath} : {channel:"chrome", args:["--allow-file-access-from-files"]};
    },
    browser => module.exports(browser),
    error => { console.error(error); process.exitCode = 1; });
}
