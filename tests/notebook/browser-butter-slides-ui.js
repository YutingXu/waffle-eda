"use strict";
// Slides tab: flag off stays cold; the strip, the slide inspector,
// reorder, a removed frame, the presentation bar with notes, return on End, and the empty deck.
const assert = require("node:assert/strict");
const S = require("../support/docs-family-ui.cjs");
const {openPanelsMenu, windowPanel} = require("../support/window-panels.cjs");

module.exports = async function slidesUI(browser) {
  const page = await S.editor(browser);
  try {
    await S.slidesProject(page);
    await page.waitForFunction(() => globalThis.WafflePrefs?.get("butter.slides") === true &&
      WaffleKeymap.commands().some(c => c.id.startsWith("butter.slides.")));
    assert.ok(!page.scripts.includes("views-panel.js"), "the panel loads only when opened");

    // Window › Panels shows "Slides" when butter.savedViews is off; clicking it opens the standalone Slides panel.
    const sub = await openPanelsMenu(page);
    const panelEntry = sub.locator('[data-dock-target="views"]');
    await panelEntry.waitFor();
    assert.equal(await panelEntry.textContent(), "Slides");
    await page.keyboard.press("Escape"); await page.keyboard.press("Escape");

    // Quick Search offers the slide commands that act by themselves while WaffleKeymap.commands() keeps them all.
    await page.locator('.work-menu[data-menu="view"] > summary').click();
    await page.locator('.work-menu[data-menu="view"] [data-action="search"]').click();
    const paletteInput = page.locator("#palette").getByRole("combobox");
    const slideTitles = await page.evaluate(() => {
      const titles = shown => WaffleButterCatalog.slides.commands
        .filter(spec => (WaffleKeymap.command("butter.slides." + spec.id).palette !== false) === shown).map(spec => spec.title);
      return {offered: titles(true), hidden: titles(false)};
    });
    assert.ok(slideTitles.offered.includes("Start slide presentation") && slideTitles.offered.includes("Export slides as PDF"));
    assert.ok(["List slides", "Add slide", "Go to slide"].every(title => slideTitles.hidden.includes(title)));
    await paletteInput.fill(">butter.slides.");
    // Wait for the filtered results, not just the list: every command that acts by itself is offered.
    await page.waitForFunction(titles => {
      const shown = new Set([...document.querySelectorAll("#palette [role=option]")].map(r => r.textContent.trim()));
      return titles.every(t => shown.has(t));
    }, slideTitles.offered);
    const paletteRows = await page.locator("#palette [role=option]").evaluateAll(rows => rows.map(r => r.textContent.trim()));
    assert.deepEqual(paletteRows.filter(t => slideTitles.hidden.includes(t)), [], "slide commands that only answer a caller stay out of Quick Search: " + paletteRows.join(", "));
    await page.keyboard.press("Escape");

    await windowPanel(page, "views");
    const panel = page.locator(".panel-views"), pane = panel.locator("[data-pane=slides]");
    const tiles = pane.locator(".docs-strip .ui-thumb");
    await tiles.first().waitFor();
    assert.equal(await panel.locator("#views-heading").textContent(), "Slides");
    assert.equal(await panel.locator(".ui-tabs").isHidden(), true, "standalone Slides hides the tab strip");

    // Toggling butter.savedViews updates the Window › Panels item and panel heading to "Views", and back to "Slides".
    await S.enable(page, ["savedViews"]);
    assert.equal(await panel.locator("#views-heading").textContent(), "Views");
    assert.equal(await panel.locator(".ui-tabs").isHidden(), false);
    assert.equal(await panel.getByRole("tab", {name:"Slides"}).getAttribute("aria-selected"), "true");
    assert.equal(await page.locator('#sub-window-panels [data-dock-target="views"]').textContent(), "Views");

    // Explicit opt-out disables Slides cleanly and removes the Window › Panels entry when Saved Views is also off.
    await page.evaluate(() => { WafflePrefs.set("butter.savedViews", false); WafflePrefs.set("butter.slides", false); });
    await panel.waitFor({state:"hidden"});
    assert.deepEqual(await S.commands(page, "butter.slides."), [], "explicit false unregisters slides commands");
    assert.equal(await page.locator('#sub-window-panels [data-dock-target="views"]:not([hidden])').count(), 0);
    await S.enable(page, ["slides"]);
    assert.equal(await page.locator('#sub-window-panels [data-dock-target="views"]').textContent(), "Slides");
    await S.enable(page, ["savedViews"]);
    await S.run(page, "butter.slides.panel");
    await tiles.first().waitFor();
    assert.equal(await panel.getByRole("tab", {name:"Slides"}).getAttribute("aria-selected"), "true");
    assert.equal(await tiles.count(), 3);
    assert.equal(await tiles.first().getAttribute("aria-current"), "true");
    await pane.locator(".docs-strip .ui-thumb canvas[data-ready=true]").first().waitFor();

    // The shared strip keeps one tab stop through selection, replacement, and an empty list.
    const states = await page.evaluate(async () => {
      const kit = await WaffleLazy.need("WaffleUIKit"), picks = [];
      const strip = WaffleDocsFamily.strip(kit, {onPick: id => picks.push(id)});
      const rows = ["a", "b", "c"].map(id => ({id, label: id}));
      document.body.append(strip.node);
      const state = () => [strip.node.querySelector("[tabindex='0']")?.dataset.id, strip.node.querySelector("[aria-current=true]")?.dataset.id];
      const observer = new MutationObserver(() => {});
      try {
        strip.update(rows);
        const initial = state();
        strip.select("b", {reveal: false});
        observer.observe(strip.node, {subtree: true, attributes: true, attributeFilter: ["tabindex", "aria-current"]});
        strip.select("c", {reveal: false});
        const touched = [...new Set(observer.takeRecords().map(record => record.target.dataset.id))].sort();
        const oldTile = strip.tile("c");
        strip.tile("c").focus();
        strip.update([rows[0], rows[1], {...rows[2], version: "new"}]);
        const replaced = oldTile !== strip.tile("c") && document.activeElement === strip.tile("c") && state();
        strip.update([{...rows[2], version: "new"}, rows[0], rows[1]]);
        const movedFocus = document.activeElement === strip.tile("c");
        strip.update([rows[1], rows[0]]);
        const fallback = document.activeElement === strip.tile("b") && state();
        strip.tile("b").dispatchEvent(new KeyboardEvent("keydown", {key: "ArrowDown", bubbles: true}));
        const routed = [document.activeElement.dataset.id, ...picks];
        strip.update([]);
        return {initial, touched, replaced, movedFocus, fallback, routed, empty: strip.node.childElementCount};
      } finally { observer.disconnect(); strip.close(); strip.node.remove(); }
    });
    assert.deepEqual(states, {initial: ["a", undefined], touched: ["b", "c"], replaced: ["c", "c"],
      movedFocus: true, fallback: ["b", undefined], routed: ["a", "a"], empty: 0});

    // Inspector: title edits are one Undo step; aspect switches in place.
    await tiles.nth(1).click();
    await pane.locator(".ui-section-title", {hasText:"Slide 2 of 3"}).waitFor();
    const title = pane.getByRole("textbox", {name:"Slide title"});
    await title.fill("Sensor input, close");
    await title.press("Enter");
    await page.waitForFunction(() => WaffleNavHost.project().slides[1].name === "Sensor input, close");
    await pane.getByRole("radio", {name:"16:9", exact:true}).click();
    await page.waitForFunction(() => WaffleNavHost.project().slides[1].aspect === "16:9");

    // Reorder from the keyboard: ⌥→ moves the current slide later, and focus stays on the tile through the repaint
    // so a follow-up keyboard move works without re-focusing.
    await tiles.nth(1).focus();
    await page.keyboard.press("Alt+ArrowRight");
    await page.waitForFunction(() => WaffleNavHost.project().slides[2].name === "Sensor input, close");
    await page.waitForFunction(() => document.querySelectorAll(".panel-views [data-pane=slides] .docs-strip .ui-thumb")[2]?.textContent.includes("Sensor input, close"));
    assert.equal(await page.evaluate(() => document.activeElement?.closest(".ui-thumb")?.textContent.includes("Sensor input, close")), true, "strip keeps focus on the reordered slide after repaint");
    await page.keyboard.press("Alt+ArrowLeft");
    await page.waitForFunction(() => WaffleNavHost.project().slides[1].name === "Sensor input, close");
    await page.waitForFunction(() => document.querySelectorAll(".panel-views [data-pane=slides] .docs-strip .ui-thumb")[1]?.textContent.includes("Sensor input, close"));
    assert.equal(await page.evaluate(() => document.activeElement?.closest(".ui-thumb")?.textContent.includes("Sensor input, close")), true, "strip keeps focus after moving back");
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await page.waitForFunction(() => WaffleNavHost.project().slides[2].name === "Sensor input, close");
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await page.waitForFunction(() => WaffleNavHost.project().slides[1].name === "Sensor input, close");
    await page.waitForFunction(() => document.querySelectorAll(".panel-views [data-pane=slides] .docs-strip .ui-thumb")[1]?.textContent.includes("Sensor input, close"));
    // The tile menu shows the strip's keys from the keymap.
    await tiles.nth(1).click({button:"right"});
    const menu = page.locator(".nav-menu[role=menu]").last();
    await menu.waitFor();
    const keys = await menu.locator("[role=menuitem]").evaluateAll(items => Object.fromEntries(items.map(item =>
      [item.querySelector(":scope > span")?.textContent, item.querySelector(":scope > .ui-shortcut")?.dataset.binding || null])));
    assert.deepEqual([keys["Move earlier"], keys["Move later"], keys["Present from here"], keys["Remove"], keys["Show slide"]],
      ["Alt+Left", "Alt+Right", "F5", "Backspace", null]);
    await page.keyboard.press("Escape");
    await menu.waitFor({state:"detached"});

    // Context menu: a right-click on a tile opens its menu 2 px up and left of the pointer; Escape closes it.
    {
      const box = await tiles.first().boundingBox(), at = [Math.round(box.x + box.width / 2), Math.round(box.y + box.height / 2)];
      await page.mouse.click(...at, {button:"right"});
      const menu = page.locator(".nav-menu[role=menu]", {has:page.getByRole("menuitem", {name:"Show slide", exact:true})});
      await menu.waitFor();
      assert.deepEqual(await menu.evaluate(node => [parseFloat(node.style.left), parseFloat(node.style.top)]), [at[0] - 2, at[1] - 2],
        "a slide's context menu starts 2 px up and left of the pointer");
      await page.keyboard.press("Escape");
      await menu.waitFor({state:"hidden"});
      await tiles.first().focus();
      for (const key of ["Shift+F10", "ContextMenu"]) {
        await page.keyboard.press(key);
        await menu.waitFor();
        const pos = await menu.evaluate(node => [parseFloat(node.style.left), parseFloat(node.style.top)]);
        assert.ok(Math.abs(pos[0] - (box.x + 8)) < 0.05, `${key} menu hangs from tile left without pointer inset (${pos[0]} vs ${box.x + 8})`);
        assert.ok(Math.abs(pos[1] - (box.y + box.height)) < 0.05, `${key} menu hangs flush below the tile (${pos[1]} vs ${box.y + box.height})`);
        await page.keyboard.press("Escape");
        await menu.waitFor({state:"hidden"});
        assert.equal(await tiles.first().evaluate(node => node === document.activeElement), true, `${key} menu Escape returns focus to the tile`);
      }
    }

    // Stale async reads and menu opens drop silently across tab switches, panel closes and project switches.
    {
      const leaks = await page.evaluate(async () => {
        const G = globalThis, B = G.WaffleButter, L = G.WaffleLazy, h = G.WaffleNavHost;
        const first = h.activeProjectId(), wait = () => new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
        const out = {};
        for (const mode of ["tab", "project"]) {
          let rejectList;
          G.WaffleButter = {...B, run: (id, args, opts) => id === "butter.slides.list" && !rejectList
            ? new Promise((_, rej) => { rejectList = rej; }) : B.run(id, args, opts)};
          try {
            await G.WaffleViewsPanel.open("slides"); await wait();
            if (mode === "tab") document.querySelector(".panel-views .ui-tab[value=views]").click();
            else await h.openProject(Waffle.project("Other", []), {copy:true, dirty:false, forceNewSlot:true});
            rejectList(new Error("stale " + mode));
            await new Promise(r => setTimeout(r, 30));
            out[mode] = [...document.querySelectorAll(".panel-views .docs-notice-slot")].map(n => n.textContent).join("");
            if (mode === "project") await h.activateProject(first);
          } finally { G.WaffleButter = B; await G.WaffleViewsPanel.open("slides"); await wait(); }
        }
        for (const mode of ["close", "tab"]) {
          let openMenu;
          G.WaffleLazy = {...L, need: name => name === "WaffleContextMenu" && !openMenu
            ? new Promise(res => { openMenu = () => res(L.need(name)); }) : L.need(name)};
          try {
            document.querySelector(".panel-views [data-pane=slides] .docs-strip .ui-thumb")
              .dispatchEvent(new MouseEvent("contextmenu", {bubbles:true, cancelable:true, clientX:200, clientY:200}));
            if (mode === "close") G.WaffleViewsPanel.close();
            else document.querySelector(".panel-views .ui-tab[value=views]").click();
            openMenu(); await new Promise(r => setTimeout(r, 30));
            out["menu_" + mode] = document.querySelectorAll(".nav-menu[role=menu]").length;
          } finally { G.WaffleLazy = L; await G.WaffleViewsPanel.open("slides"); await wait(); }
        }
        return out;
      });
      assert.deepEqual(leaks, {tab: "", project: "", menu_close: 0, menu_tab: 0});
      await tiles.first().waitFor();
    }

    // Presentation: chrome hides, the bar steps, notes show as text, End returns the camera.
    const before = await page.evaluate(() => ({doc:WaffleNavHost.currentId(), cx:WaffleNavHost.view().camera().cx}));
    await pane.getByRole("button", {name:"Present", exact:true}).click();
    const bar = page.locator(".docs-stage-bar");
    await page.waitForFunction(() => document.querySelector(".docs-stage-bar .ui-pager-position")?.textContent === "1 of 3");
    assert.equal(await page.locator(".appbar").isVisible(), false, "the window chrome steps aside");
    assert.equal(await bar.getByRole("button", {name:"Previous slide"}).isDisabled(), true);
    await page.keyboard.press("Space");
    await page.waitForFunction(() => document.querySelector(".docs-stage-bar .ui-pager-position").textContent === "2 of 3");
    await bar.getByRole("button", {name:"Notes"}).click();
    const notes = page.locator(".docs-notes");
    await notes.waitFor();
    assert.match(await notes.textContent(), /Walk through the linked input\./);
    assert.match(await notes.textContent(), /Next: Backup view/);
    assert.equal(await bar.locator(".ui-badge").isVisible(), true, "a partial slide says so");
    assert.equal(await bar.getByRole("button", {name:"Presenter window"}).isDisabled(), true, "no second window without Project windows");
    // Right-drag pans (the user's pan gesture); the bar offers the way back to the slide's camera.
    await page.mouse.move(600, 300); await page.mouse.down({button:"right"}); await page.mouse.move(660, 340, {steps:4}); await page.mouse.up({button:"right"});
    await bar.getByRole("button", {name:"Back to slide"}).waitFor();
    await page.keyboard.press("Escape"); // closes notes first
    await notes.waitFor({state:"detached"}).catch(() => notes.waitFor({state:"hidden"}));
    await page.keyboard.press("Escape");
    await bar.waitFor({state:"detached"});
    await page.waitForFunction(b => WaffleNavHost.currentId() === b.doc, before);
    assert.equal(await page.locator(".appbar").isVisible(), true);

    // Another project ends the presentation and its second window, and says nothing. The next one begins anew.
    await page.evaluate(() => {
      const G = globalThis, h = G.WaffleNavHost;
      G.__toasts = []; G.__closed = 0; G.__was = {show:G.WaffleToast.show, toast:G.WaffleToast, folder:h.folderProject};
      G.WaffleToast = {...G.WaffleToast, show:(text, ...o) => { G.__toasts.push(text); return G.__was.show(text, ...o); }};
      G.WaffleProjectWindowClient = {isMirror:() => false, openAuxiliary:async () => ({windowId:"presenter", update:async () => true, close:async () => { G.__closed++; }})};
      G.WafflePrefs.set("butter.windows", true); h.folderProject = () => ({});
    });
    const present = async () => {
      await pane.getByRole("button", {name:"Present", exact:true}).click();
      await page.waitForFunction(() => / of 3$/.test(document.querySelector(".docs-stage-bar .ui-pager-position")?.textContent) && document.querySelector(".docs-stage-bar .ui-toolbar-title").textContent !== "Opening…");
    };
    const session = () => page.evaluate(async () => (await WaffleButter.run("butter.slides.presenter")).result.status);
    await present();
    await bar.getByRole("button", {name:"Presenter window"}).click();
    await page.waitForFunction(() => __toasts.includes("Presenter window is open."));
    await page.evaluate(() => { WaffleNavHost.folderProject = __was.folder; WafflePrefs.set("butter.windows", false); delete globalThis.WaffleProjectWindowClient; __toasts.length = 0; });
    assert.equal(await session(), "ready", "control");
    await page.evaluate(async () => { const h = WaffleNavHost; globalThis.__first = h.activeProjectId(); await h.openProject(Waffle.project("Other", []), {copy:true, dirty:false, forceNewSlot:true}); });
    await bar.waitFor({state:"detached"});
    await page.waitForTimeout(400);
    assert.deepEqual(await page.evaluate(() => [__toasts, __closed]), [[], 1]);
    await page.evaluate(() => WaffleNavHost.activateProject(__first));
    assert.equal(await session(), "inactive");
    const from = await page.evaluate(async before => { const h = WaffleNavHost, id = h.project().documents.find(d => d.id !== before.doc).id; await h.selectDocument(id); return id; }, before);
    assert.equal(await page.evaluate(() => WaffleNavHost.currentId()), from);
    await present(); await page.keyboard.press("End");
    await page.waitForFunction(() => document.querySelector(".docs-stage-bar .ui-pager-position").textContent === "3 of 3");
    await page.keyboard.press("Escape"); await bar.waitFor({state:"detached"});
    await page.waitForFunction(id => WaffleNavHost.currentId() === id, from);
    await page.evaluate(id => WaffleNavHost.selectDocument(id), before.doc);
    // Ended before its first slide was asked for, or while it is on its way, a presentation leaves no deck behind.
    for (const [early, command] of [[true, "slides.start"], [false, "slides.start"], [true, "savedViews.present"]]) {
      const starts = await page.evaluate(async ([early, command]) => {
        const G = globalThis, h = G.WaffleNavHost, B = G.WaffleButterEditor, deck = G.WaffleDocsFamily.active, open = h.selectDocument;
        let starts = 0;
        G.WaffleButterEditor = {...B, apply:(id, args) => { if (id === "butter." + command) starts++; return B.apply(id, args); }};
        h.selectDocument = async id => { await new Promise(done => setTimeout(done, 100)); return open(id); };   // a sheet that loads
        void WaffleViewsPanel[command === "slides.start" ? "presentSlides" : "presentViews"]();
        while (!(early ? deck() : starts)) await new Promise(done => setTimeout(done));
        deck().end("user"); await new Promise(done => setTimeout(done, 600));
        h.selectDocument = open; G.WaffleButterEditor = B; return starts;
      }, [early, command]);
      assert.equal(await bar.count(), 0);
      assert.equal(await session(), "inactive", early ? "ended before its start" : "ended during its start");
      assert.equal(starts, early ? 0 : 1, command);
      assert.equal(await page.evaluate(() => WaffleNavHost.currentId()), before.doc);
    }
    // One ended while its first slide is on its way leaves the next one alone.
    await page.evaluate(async () => {
      const h = WaffleNavHost, open = h.selectDocument, deck = WaffleDocsFamily.active, wait = ms => new Promise(done => setTimeout(done, ms));
      h.selectDocument = async id => { h.selectDocument = open; await wait(900); return open(id); };   // only the first is slow
      void WaffleViewsPanel.presentSlides(); await wait(150); deck().end("user"); void WaffleViewsPanel.presentSlides(); await wait(1800);
    });
    assert.equal(await session(), "ready", "the second presentation runs"); await page.keyboard.press("ArrowRight");
    await page.waitForFunction(() => document.querySelector(".docs-stage-bar .ui-pager-position")?.textContent === "2 of 3", null, {timeout:3000});
    await page.keyboard.press("Escape"); await bar.waitFor({state:"detached"}); await page.waitForTimeout(400);
    await page.evaluate(id => WaffleNavHost.selectDocument(id), before.doc);
    // The same project under a new object (a refresh) does not hide that a presentation could not be ended.
    await present();
    await page.evaluate(() => { __toasts.length = 0; const project = WaffleNavHost.project; globalThis.__B = WaffleButterEditor;
      WaffleButterEditor = {...__B, apply:async (id, args) => { if (id !== "butter.slides.stop") return __B.apply(id, args);
        WaffleNavHost.project = () => ({...project()}); try { return await __B.apply(id, args); } finally { WaffleNavHost.project = project; } }}; });
    await page.keyboard.press("Escape"); await bar.waitFor({state:"detached"});
    await page.waitForFunction(() => __toasts.length, null, {timeout:3000}).catch(() => {});
    assert.equal((await page.evaluate(() => __toasts)).length, 1, "what went wrong is said");
    await page.evaluate(async () => { WaffleButterEditor = __B; await __B.apply("butter.slides.stop", {}); });
    // Another project opened while the presenter window opens: that window closes again, and nothing is said.
    await present();
    await page.evaluate(() => { __toasts.length = 0; __closed = 0; WafflePrefs.set("butter.windows", true); WaffleNavHost.folderProject = () => ({});
      globalThis.WaffleProjectWindowClient = {isMirror:() => false, visibleTabs:tabs => tabs, openAuxiliary:() => new Promise(done => { globalThis.__open = () => done({windowId:"presenter", update:async () => true, close:async () => { __closed++; }}); })}; });
    await page.keyboard.press("End"); await page.waitForFunction(() => document.querySelector(".docs-stage-bar .ui-pager-position").textContent === "3 of 3");
    await bar.getByRole("button", {name:"Presenter window"}).click(); await page.waitForFunction(() => globalThis.__open);
    await page.evaluate(async () => { const h = WaffleNavHost; h.folderProject = __was.folder; await h.openProject(Waffle.project("Other", []), {copy:true, dirty:false, forceNewSlot:true}); __open(); });
    await page.waitForFunction(() => __closed === 1); await page.waitForTimeout(400);
    assert.deepEqual(await page.evaluate(() => __toasts), []);
    await page.evaluate(() => { WafflePrefs.set("butter.windows", false); delete globalThis.WaffleProjectWindowClient; WaffleToast = __was.toast; return WaffleNavHost.activateProject(__first); });
    assert.equal(await session(), "inactive", "its deck has ended with it");
    await page.evaluate(id => WaffleNavHost.selectDocument(id), before.doc);

    // A removed frame marks its tile and offers a new source.
    await page.evaluate(() => {
      const h = WaffleNavHost, d = h.project().documents[0], f = d.items.find(i => i.kind === "textframe" && i.role === "frame");
      h.edit(() => d.items.splice(d.items.indexOf(f), 1), "Delete frame", new Set([f.id]));
    });
    await pane.locator(".docs-strip .ui-thumb[data-state=failed]").waitFor();
    await tiles.first().click();
    await pane.getByRole("button", {name:"Change source…"}).waitFor();
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await pane.locator(".docs-strip .ui-thumb[data-state=failed]").waitFor({state:"detached"});

    // Export… dropdown opens and toggles closed with Export PDF… and Export PowerPoint (.pptx)… entries.
    const exportBtn = pane.getByRole("button", {name:"Export", exact:true});
    await exportBtn.click();
    const exportDropdown = page.locator(".nav-menu.action-menu[role=menu]").last();
    await exportDropdown.waitFor();
    assert.equal(await exportBtn.getAttribute("aria-expanded"), "true");
    await exportDropdown.getByRole("menuitem", {name:"Export PDF…", exact:true}).waitFor();
    const pptxItem = exportDropdown.getByRole("menuitem", {name:"Export PowerPoint (.pptx)…", exact:true});
    await pptxItem.waitFor();
    // The bundled PowerPoint Export is on by default, so its entry is enabled and no Enable entry shows.
    assert.equal(await page.evaluate(() => WaffleExtensions.list().find(e => e.id === "waffle.pptx")?.enabled), true);
    assert.equal(await pptxItem.isEnabled(), true);
    assert.equal(await exportDropdown.getByRole("menuitem", {name:"Enable PowerPoint export…"}).count(), 0);
    await exportBtn.click();
    await exportDropdown.waitFor({state:"hidden"});
    assert.equal(await exportBtn.getAttribute("aria-expanded"), "false");
    // Turned off, the entry is disabled and the menu offers to enable it.
    await page.evaluate(() => WaffleExtensions.setEnabled("waffle.pptx", false));
    await exportBtn.click();
    await exportDropdown.waitFor();
    assert.equal(await exportDropdown.getByRole("menuitem", {name:"Export PowerPoint (.pptx)…", exact:true}).isDisabled(), true);
    await exportDropdown.getByRole("menuitem", {name:"Enable PowerPoint export…", exact:true}).waitFor();
    await page.keyboard.press("Escape");
    await exportDropdown.waitFor({state:"hidden"});
    assert.equal(await exportBtn.getAttribute("aria-expanded"), "false");
    await page.evaluate(() => WaffleExtensions.setEnabled("waffle.pptx", true));

    // Empty deck: navigation and export disabled, a first-slide action offered.
    await page.evaluate(async () => { for (const s of [...WaffleNavHost.project().slides]) await WaffleButterEditor.apply("butter.slides.remove", {id:s.id}); });
    await pane.locator(".ui-empty", {hasText:"No slides"}).waitFor();
    assert.equal(await pane.getByRole("button", {name:"Present", exact:true}).isDisabled(), true);
    assert.equal(await exportBtn.isDisabled(), true);
    await page.evaluate(() => WafflePrefs.set("butter.savedViews", false));
    await page.waitForFunction(() => document.querySelector(".panel-views #views-heading")?.textContent === "Slides");
    await pane.getByRole("button", {name:"Add saved view"}).waitFor({state:"detached"});
    assert.doesNotMatch(await pane.locator(".ui-empty").textContent(), /save a view|saved view/i);
    await pane.getByRole("button", {name:"Add current frame"}).click();
    await page.waitForFunction(() => WaffleNavHost.project().slides.length === 1);
    // A project opened in place of the presented one ends it as quietly.
    await S.slidesProject(page);
    await page.waitForFunction(() => WaffleNavHost.project().slides.length === 3);
    await present();
    await page.evaluate(() => { globalThis.__toasts = []; const show = WaffleToast.show; WaffleToast = {...WaffleToast, show:(text, ...o) => { __toasts.push(text); return show(text, ...o); }}; });
    await page.evaluate(() => WaffleNavHost.replaceProject(Waffle.project("Other", []), {force:true, copy:true}));
    await bar.waitFor({state:"detached"}); await page.waitForTimeout(400);
    assert.deepEqual(await page.evaluate(() => __toasts), []);
    assert.equal(await session(), "empty");
    assert.deepEqual(page.errors, []);
    console.log("PASS slides tab: cold default, strip and inspector, reorder, presentation with notes and return, removed frame, empty deck");
  } finally { await page.close(); }
};

if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  (async () => {
    const browser = await chromium.launch({...(process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"}), args:["--allow-file-access-from-files"]});
    try { await module.exports(browser); } finally { await browser.close(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
