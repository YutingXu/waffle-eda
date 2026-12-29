"use strict";

// Home, Get set up and the Projects panel in a real browser (preview feedback, 20 November 2026):
//  1. Right-click anywhere opens the app's menu or none; the browser's own menu (Reload, Back…) is
//     left only to text fields. The Projects panel, the empty left pane and the tabs open project and
//     document menus as Altium's Projects panel does.
//  2. Close project asks about unsaved edits (Cancel keeps them), then returns to Home and an empty
//     workspace. Add Existing to Project adds a document beside the open ones, once.
//  3. An Altium .PrjPcb chosen alone asks for its folder and opens every document it lists.
//  4. Welcome and Get set up: first-run choices apply a preset. The returning Home filters
//     genuine recents, and the advanced steps retain their keyboard and touch behavior.
// Fixture: tests/fixtures/altium/pidp11-io-expander (see its NOTICE). Run from integration-browser.cjs.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const ALTIUM = path.join(__dirname, "../fixtures/altium/pidp11-io-expander");
const INDEX = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;

async function checkWelcomeGeometry(home) {
  const measure = await home.evaluate(async dialog => {
    // Visibility starts before the opening transform returns to its resting geometry.
    await new Promise(resolve => requestAnimationFrame(resolve));
    await Promise.allSettled(dialog.getAnimations().map(animation => animation.finished));
    const node = selector => dialog.querySelector(selector);
    const rect = selector => node(selector).getBoundingClientRect();
    const inGrid = (grid, child) => [...node(grid).querySelectorAll(child)];
    const widths = nodes => nodes.map(el => Math.round(el.getBoundingClientRect().width));
    const middle = b => b.top + b.height / 2;
    const head = rect(".sp-right-head"), title = rect(".sp-page-title"), close = rect(".sp-right-head > .ui-close");
    const coming = rect(".sp-coming"), templates = rect(".sp-template-section"), learn = rect(".sp-docs");
    return {
      shell:dialog.getBoundingClientRect().width, content:head.width,
      origins:widths(inGrid(".sp-origins", ".sp-origin")), cards:widths(inGrid(".sp-templates", ".sp-card")),
      titleY:inGrid(".sp-origins", "strong").map(el => el.getBoundingClientRect().top),
      subtitles:inGrid(".sp-origins", "span").map(el => [el.textContent,el.getBoundingClientRect().height]),
      itemWeights:[getComputedStyle(node(".sp-origin strong")).fontWeight,getComputedStyle(node(".sp-card strong")).fontWeight],
      headingWeights:[getComputedStyle(node(".sp-coming .ui-section-title")).fontWeight,getComputedStyle(node(".sp-template-section .ui-section-title")).fontWeight],
      close:[close.width,close.height,close.right-head.right,middle(close)-middle(title)],
      gap:[coming.top-head.bottom,templates.top-coming.bottom,learn.top-templates.bottom],
      leftBottom:getComputedStyle(node(".sp-left")).paddingBottom
    };
  });
  assert.equal(measure.shell,1048);
  assert.equal(measure.content,702);
  assert.deepEqual(measure.origins,Array(5).fill(134));
  assert.deepEqual(measure.cards,Array(6).fill(229),"three cards a row, 8 px apart");
  assert.equal(new Set(measure.titleY).size,1,"every origin title starts on the same baseline");
  assert.deepEqual(measure.subtitles,[["Altium keys",15],["KiCad keys",15],["Function keys",15],["One-letter tools",15],["Waffle defaults",15]]);
  assert.deepEqual(measure.itemWeights,["500","500"]);
  assert.deepEqual(measure.headingWeights,["600","600"]);
  assert.deepEqual(measure.close,[24,24,0,0],"Close is the library close and aligns with the title and content edge");
  assert.deepEqual(measure.gap,[24,24,24]);
  assert.equal(measure.leftBottom,"24px");
}

async function checkFreshSystemAppearance(browser) {
  const context = await browser.newContext({viewport:{width:1440,height:900},colorScheme:"light",reducedMotion:"reduce"});
  try {
    const page = await context.newPage();
    await page.goto(INDEX);
    const home = page.locator("dialog.sp-dialog[open]");
    await home.getByRole("heading",{name:"Welcome to Waffle",exact:true}).waitFor();
    assert.deepEqual(await page.evaluate(() => [WaffleTheme.get().followSystem,document.documentElement.dataset.theme]),[true,"light"]);
    assert.ok(await home.evaluate(d => d === document.activeElement),"native modal opened with focus on Welcome");
    await page.emulateMedia({colorScheme:"dark"});
    await page.waitForFunction(() => document.documentElement.dataset.theme === "dark");
    // Cancelling a slow template build must not replace Home or open
    // another project after the user has returned to the launcher.
    assert.equal(await page.evaluate(async () => {
      const templates = WaffleTemplates, h = WaffleNavHost, original = h.project();
      let finish, opened = 0;
      const pending = new Promise(resolve => { finish = resolve; });
      const open = h.openProject;
      globalThis.WaffleTemplates = {...templates, build:() => pending};
      h.openProject = async () => { opened++; return false; };
      try {
        document.querySelector(".sp-card").click();
        WaffleStartPage.close();
        WaffleStartPage.open();
        finish(WaffleParts.example());
        await new Promise(resolve => setTimeout(resolve, 0));
        return h.project() === original && !opened && WaffleStartPage.isOpen();
      } finally { globalThis.WaffleTemplates = templates; h.openProject = open; }
    }), true);
    await page.keyboard.press("Enter");
    const create = page.getByRole("dialog",{name:"New project",exact:true});
    const field = create.getByRole("textbox",{name:"New project",exact:true});
    await field.waitFor();
    assert.ok(await field.evaluate(input => input === document.activeElement),"Enter opens and focuses the actual New Project field");
    await field.fill("Welcome keyboard test");
    await field.press("Enter");
    await page.waitForFunction(() => WaffleNavHost.project().name === "Welcome keyboard test");
  } finally { await context.close(); }
}

module.exports = async function homeProjects(browser) {
  await checkFreshSystemAppearance(browser);
  const context = await browser.newContext({viewport:{width:1440,height:900},colorScheme:"dark",reducedMotion:"no-preference"});
  const page = await context.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  const menu = () => page.locator(".nav-menu-portal > .nav-menu[role=menu]").last();
  const entries = async () => (await menu().locator(".nav-menu-item").allInnerTexts()).map(t => t.split("\n")[0].trim());
  try {
    await page.clock.install();
    await page.goto(INDEX);
    const home = page.locator("dialog.sp-dialog[open]");
    const openHome=async()=>{
      const help=page.locator('.work-menu[data-menu="help"]');
      await help.locator("summary").click();
      await help.locator('[data-action="start-page"]').click();
    };
    const welcome = home.getByRole("heading",{name:"Welcome to Waffle",exact:true});
    await welcome.waitFor();
    assert.deepEqual(await page.evaluate(() => [WaffleTheme.get().followSystem,document.documentElement.dataset.theme]),[true,"dark"]);
    await checkWelcomeGeometry(home);
    const newProject = home.getByRole("button",{name:"New project…",exact:true});
    assert.ok(await home.evaluate(d => d === document.activeElement && getComputedStyle(d).outlineStyle === "none"));
    assert.equal(await newProject.evaluate(b => b.matches(":focus-visible")),false);
    await page.keyboard.press("Tab");
    assert.ok(await newProject.evaluate(b => b === document.activeElement && b.matches(":focus-visible") &&
      getComputedStyle(b).outlineStyle !== "none"),"first Tab reveals the New Project focus ring");
    const origins = home.getByRole("radiogroup",{name:"Coming from",exact:true});
    assert.equal(await origins.getByRole("radio").count(),5,"five first-run origins are exposed");
    const altium = origins.getByRole("radio",{name:/^Altium/}), kicad = origins.getByRole("radio",{name:/^KiCad/});
    await altium.focus();
    await altium.press("ArrowRight");
    await page.waitForFunction(()=>WaffleKeymap.preset()==="kicad" && globalThis.WaffleWelcome?.value("from","wheel")==="zoom");
    assert.equal(await kicad.isChecked(),true);
    assert.ok(await welcome.isVisible(),"an origin updates preferences without leaving Welcome");
    await home.locator(".sp-card:visible").nth(5).waitFor();
    assert.equal(await home.locator(".sp-card:visible").count(),6,"six real template actions are featured on first run");
    await home.getByRole("button",{name:"All templates…",exact:true}).click();
    assert.ok(await home.locator(".sp-card:visible").count()>6,"All templates opens the registered template collection");
    await home.getByRole("button",{name:"Featured templates",exact:true}).click();
    assert.equal(await home.locator(".sp-card:visible").count(),6);
    await home.getByRole("button",{name:"Getting started",exact:true}).click();
    const guide = page.getByRole("dialog",{name:"Getting started",exact:true});
    await guide.getByRole("heading",{name:"Welcome and recent projects",exact:true}).waitFor();
    const paletteKeys = await page.evaluate(() => WaffleKeymap.displayKeys("Mod+Shift+P", true)[0].join("+"));
    assert.ok((await guide.locator('kbd.ui-shortcut[data-variant="inline-keycap"] .shortcut-spoken').allTextContents()).includes(paletteKeys),
      "the local guide renders the palette keys through the shared platform shortcut control");
    await page.keyboard.press("Escape");
    await guide.waitFor({state:"hidden"});
    await welcome.waitFor();

    // ---- 4. Get set up
    await home.locator('[data-start-action="customise"]').click();
    await home.locator(".wl-panel .wl-step").first().waitFor();
    const from = home.locator('.wl-step[data-step="from"] .wl-head');
    if (await from.getAttribute("aria-expanded") !== "true") await from.click();
    await page.click('.wl-step[data-step="from"] label.wl-option:has(input[value="altium"])');
    await page.waitForFunction(() => WaffleWelcome.state().open === "theme");
    assert.ok(await page.evaluate(() => WaffleWelcome.state().done.from), "Coming from is done");
    await page.click('.wl-step[data-step="theme"] label.wl-option:has(input[value="light"])');
    await page.clock.runFor(700);
    assert.equal(await page.evaluate(() => WaffleWelcome.state().open), "theme", "theme choices stay open to compare");
    await page.click('.wl-step[data-step="units"] .wl-head');
    await page.focus('.wl-step[data-step="units"] input[value="mm"]');
    await page.keyboard.press("ArrowDown");
    await page.clock.runFor(700);
    assert.deepEqual(await page.evaluate(() => [WaffleWelcome.state().open, WafflePrefs.get("general.units")]), ["units", "mil"], "arrow keys choose without moving on");
    await page.click('.wl-step[data-step="units"] label.wl-option:has(input[value="mm"])');
    await page.waitForFunction(() => WaffleWelcome.state().open === "mouse");
    const inView = await page.evaluate(() => {
      const h = document.querySelector('.wl-step[data-step="mouse"] .wl-head').getBoundingClientRect(), c = document.querySelector(".sp-right").getBoundingClientRect();
      return h.top >= c.top - 1 && h.bottom <= c.bottom + 1;
    });
    assert.ok(inView, "the next step scrolls into view");
    await page.click('.wl-step[data-step="mouse"] label.wl-option:has(input[value="zoom"])');
    await page.waitForFunction(() => WaffleWelcome.state().open === "motion");
    assert.ok(await page.evaluate(() => WaffleWelcome.state().done.mouse), "the wheel choice alone completes Mouse and navigation");
    for (const level of ["full", "reduce", "off"]) {
      await page.click(`.wl-step[data-step="motion"] label.wl-option:has(input[value="${level}"])`);
      const shown = await page.evaluate(() => ({level: document.querySelector(".wl-motion-stage").dataset.level,
        list: [...document.querySelectorAll(".wl-motion-list li")].map(li => li.textContent), theme: WaffleTheme.effectivePreset()}));
      assert.equal(shown.level, level);
      assert.ok(shown.list.length >= 3 && shown.theme === "light", "Animations lists what moves at " + level + " and keeps the theme");
    }
    assert.equal(await page.evaluate(() => WaffleWelcome.state().open), "motion", "Animations stays open to compare");
    await page.getByRole("button", {name: "Finish setup"}).click();
    assert.ok(await page.evaluate(() => WaffleNavHost.isStarter() && WaffleStartPage.isOpen()), "Finish setup stays on Home with an empty workspace");
    await home.locator('[data-start-action="close"]').click();
    await home.waitFor({state:"hidden"});
    const fileMenu = page.locator('.work-menu[data-menu="file"]');
    const fileMenuButton = fileMenu.locator(':scope > summary');
    const fileClose = fileMenu.getByRole("menuitem", {name:"Close project", exact:true});
    await fileMenuButton.press("Enter");
    await fileClose.waitFor();
    assert.ok(await fileClose.isDisabled(), "File cannot close the empty starter workspace");
    await page.keyboard.press("Escape");
    await openHome();

    // ---- 1. Context menus: right-click on Home and on every editor surface.
    await page.evaluate(() => { window.__menus = []; addEventListener("contextmenu", e => window.__menus.push(e.defaultPrevented)); });
    const rightClick = async (selector, where) => {
      const target = typeof selector==="string" ? page.locator(selector).first() : selector;
      const box = await target.boundingBox();
      assert.ok(box, target + " is shown");
      await page.evaluate(() => { window.__menus.length = 0; });
      const [x, y] = where ? where(box) : [box.x + Math.min(box.width / 2, 12), box.y + box.height / 2];
      await page.mouse.click(x, y, {button: "right"});
      return page.evaluate(() => window.__menus.slice());
    };
    const returning=home.getByRole("heading",{name:"Recent projects",exact:true});
    await returning.waitFor();
    assert.deepEqual(await rightClick(returning), [true], "Home: no browser menu");
    const filter=home.getByRole("searchbox",{name:"Filter recent projects",exact:true});
    const filterIcon = await home.locator(".sp-filter > .icon").boundingBox();
    assert.ok(filterIcon, "the recent project filter has a visible search icon");
    await page.mouse.click(filterIcon.x + filterIcon.width / 2, filterIcon.y + filterIcon.height / 2);
    assert.ok(await filter.evaluate(input=>document.activeElement===input),"clicking the search icon focuses the recent project filter");
    assert.deepEqual(await rightClick(filter), [true], "Home text fields use the application editing menu");
    const editing = page.getByRole("menu", {name:"Text", exact:true});
    await editing.getByRole("menuitem", {name:"Select all"}).waitFor();
    await page.keyboard.press("Escape");
    await editing.waitFor({state:"hidden"});
    const openShortcut=await page.evaluate(()=>WaffleKeymap.mac?"Meta+o":"Control+o");
    const [chooser]=await Promise.all([page.waitForEvent("filechooser"),filter.press(openShortcut)]);
    await chooser.setFiles([]);
    // A cancelled chooser leaves Home exactly as it was (browser-welcome-open.js covers Import too).
    assert.equal(await page.evaluate(()=>WaffleStartPage.isOpen()),true,"cancelling Open from Home keeps Home");
    await page.getByRole("button", {name: "Try the demo", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.project().name === "Sensor interface" && !WaffleStartPage.isOpen());
    await page.evaluate(async()=>{
      const host=WaffleNavHost;
      host.edit(()=>{host.doc().name += " QA";});
      await WaffleAutosave.flush();
      await host.replaceProject(WaffleParts.example(),{copy:true,force:true,dirty:false});
    });
    await openHome();
    await home.getByRole("heading",{name:"Recent projects",exact:true}).waitFor();
    const recent=home.locator(".sp-recent-item").filter({hasText:"Sensor interface"});
    await recent.waitFor();
    assert.equal(await home.locator(".sp-card:visible").count(),4,"returning Home keeps four featured templates");
    await filter.fill("there is no such saved project");
    await recent.waitFor({state:"hidden"});
    await filter.fill("sensor interface");
    await recent.waitFor();
    await home.locator('[data-start-action="close"]').click();
    await home.waitFor({state:"hidden"});
    await fileMenuButton.press("Enter");
    await fileClose.waitFor();
    assert.ok(await fileClose.isEnabled(), "opening a real project enables File Close project");
    await page.keyboard.press("Escape");
    for (const selector of [".appbar .brand", ".quick-access .command-link", "#status", "#inspector", "#tools", ".editor-tabbar"]) {
      assert.deepEqual(await rightClick(selector), [true], selector + ": no browser menu");
      await page.keyboard.press("Escape");
      await page.locator(".nav-menu-portal").waitFor({state: "detached"});
    }
    for (const [selector, where, want] of [
      [".project-tree > summary", null, ["Validate project", "Add new to project", "Add existing document to project…", "Save project", "Save as…", "Close project", "Open…", "Project options…"]],
      ["#navigator", box => [box.x + box.width / 2, box.y + box.height - 20], ["Add existing document to project…", "Close project"]],
      ["#documents [data-doc]", null, ["Open document", "Rename document…", "Save project"]],
      ["#document-tabs [data-tab]", null, ["Open document", "Rename document…"]]]) {
      assert.deepEqual(await rightClick(selector, where), [true], selector + ": the app's menu, not the browser's");
      await menu().waitFor();
      const got = await entries();
      for (const w of want) assert.ok(got.includes(w), selector + " menu has " + w + ": " + got.join(", "));
      await page.keyboard.press("Escape");
      await menu().waitFor({state: "detached"});
    }

    // ---- 2. Add Existing to Project, then Close project.
    // Undo, like Add Existing, replaces the project object, and the Projects panel follows in its next frame. A
    // right-click on the project, or a press on its menu button, before that frame opens the project's menu.
    assert.deepEqual(await page.evaluate(async () => {
      const H = WaffleNavHost, original = H.project();
      const next = Waffle.project("Undo Open control", []);
      await H.replaceProject(next, {force:true, dirty:false});
      const opened = H.project() === next;
      const menus = [], summary = document.querySelector(".project-tree > summary"), box = summary.getBoundingClientRect();
      // The panel shows `next`; the undo then restores the original project object without a frame between.
      const undoUnseen = () => { H.flushChrome(); H.historyGo(-1); };
      const shown = async want => {
        const menu = await WaffleLazy.need("WaffleContextMenu"), rows = [...document.querySelectorAll(".nav-menu-portal .nav-menu-item")];
        menus.push(rows.some(row => row.textContent.startsWith(want)));
        menu.close(false, true);
      };
      undoUnseen();
      summary.dispatchEvent(new MouseEvent("contextmenu", {bubbles:true, cancelable:true, button:2, clientX:box.left + 12, clientY:box.top + box.height / 2}));
      await shown("Add existing document to project…");
      H.historyGo(1); undoUnseen();
      summary.closest(".project-entry").querySelector('[data-project-menu="more"]').click();
      await shown("Validate project");
      return [opened, H.project() === original, menus];
    }), [true, true, [true, true]], "ordinary project replacement stays undoable, and the project's menus open before the panel follows it");
    // A refresh of the same project while its menu is open (a workspace window's mirror refresh; Add Existing and a
    // history branch switch do the same) replaces the project object: the chosen command still acts. (Another
    // project taking its place leaves the old menu inert: browser-workbench-tree.js, projectMenuTargets.)
    assert.deepEqual(await page.evaluate(async () => {
      const H = WaffleNavHost, act = H.act, acted = [], modules = WaffleLazy.forAction("erc", H.doc().kind);
      if (modules) await WaffleLazy.need(modules);
      const shown = H.project(), summary = document.querySelector(".project-tree > summary"), box = summary.getBoundingClientRect();
      summary.dispatchEvent(new MouseEvent("contextmenu", {bubbles:true, cancelable:true, button:2, clientX:box.left + 12, clientY:box.top + box.height / 2}));
      await WaffleLazy.need("WaffleContextMenu");
      const item = [...document.querySelectorAll(".nav-menu-portal .nav-menu-item")].find(row => row.textContent.startsWith("Project options…"));
      const same = await H.replaceProject(Waffle.clone(shown), {workspaceMirror:true, force:true});
      H.act = action => { acted.push(action); };
      try { item.click(); } finally { H.act = act; }
      return [same && H.project() !== shown, acted];
    }), [true, ["erc"]], "a project menu command chosen after a refresh replaced the project object still acts");

    // Add Existing waits on its file chooser. Another project in the project's place meanwhile (here the undo of the
    // Open that showed it) gets nothing, and the status line says so.
    const addExisting = async during => {
      await rightClick(".project-tree > summary");
      await menu().waitFor();
      const [chooser] = await Promise.all([page.waitForEvent("filechooser"), menu().locator(".nav-menu-item", {hasText: "Add existing document to project…"}).click()]);
      await during?.();
      await chooser.setFiles(path.join(ALTIUM, "PiDP11IOExpander.SchDoc"));
    };
    const shownBefore = await page.evaluate(() => [WaffleNavHost.project().name, WaffleNavHost.project().documents.length]);
    await page.evaluate(() => WaffleNavHost.replaceProject(Waffle.project("Chooser control", []), {force:true, dirty:false}));
    await page.waitForFunction(() => document.querySelector(".project-tree > summary")?.textContent.includes("Chooser control"));
    await addExisting(() => page.evaluate(() => WaffleNavHost.historyGo(-1)));
    await page.waitForFunction(() => /The project changed\./.test(document.getElementById("status")?.textContent || ""));
    assert.deepEqual(await page.evaluate(() => [WaffleNavHost.project().name, WaffleNavHost.project().documents.length]), shownBefore,
      "a document chosen for another project joins neither");

    // A refresh of the same project while the chooser is open (a workspace window's mirror refresh; undo and redo do
    // the same) replaces the project object: the chosen document still joins the project.
    const before = await page.evaluate(() => WaffleNavHost.project().documents.map(d => d.id));
    await addExisting(() => page.evaluate(() => WaffleNavHost.replaceProject(Waffle.clone(WaffleNavHost.project()), {workspaceMirror:true, force:true})));
    await page.waitForFunction(n => WaffleNavHost.project().documents.length === n + 1, before.length, {timeout: 60000}).catch(async e => {
      throw Error(e.message + " " + JSON.stringify(await page.evaluate(() => ({status: document.getElementById("status")?.textContent,
        docs: WaffleNavHost.project().documents.map(d => d.name), dialogs: [...document.querySelectorAll("dialog[open]")].map(d => d.textContent.slice(0, 160))}))));
    });
    const added = await page.evaluate(() => ({name: WaffleNavHost.project().name, docs: WaffleNavHost.project().documents.map(d => d.id), dirty: WaffleNavHost.isDirty()}));
    assert.equal(added.name, "Sensor interface", "the open project stays");
    assert.ok(before.every(id => added.docs.includes(id)) && added.dirty, "the document joins the open project as an unsaved edit");
    await addExisting();
    await page.waitForFunction(() => /already in the project/.test(document.getElementById("status")?.textContent || "") || !!document.querySelector("dialog[open]"), null, {timeout: 60000});
    await page.evaluate(() => { for (const d of document.querySelectorAll("dialog[open]")) d.close(); });
    assert.equal(await page.evaluate(() => WaffleNavHost.project().documents.length), before.length + 1, "the same document is not added twice");

    // An undo that would bring another project back cannot ask the editor tabs, as Open does: while a tab holds an
    // unsaved draft (made after the Open, so the Open's own question never saw it), the undo does not happen and
    // the status line says so. With the draft gone, it does.
    assert.deepEqual(await page.evaluate(async () => {
      const H = WaffleNavHost, home = H.project().name, steps = () => H.undoSteps().history.length;
      await WaffleLazy.need("WaffleLibrary");
      await H.replaceProject(Waffle.project("Draft control", WaffleParts.catalogue), {force:true, dirty:false});
      const def = H.project().library.find(d => d.symbol), tab = "symbol-editor:" + def.id, before = steps();
      const draft = def => {
        const editor = WaffleLibraryPanelUI.openSymbolEditor({project: H.project(), info() {}}, def, {asTab: true});
        editor.change(() => { editor.meta.description = "Unsaved across an undo"; });
      };
      draft(def);
      H.historyGo(-1);
      const held = [H.project().name, steps() === before, WaffleDocViews.isOpen(tab), document.getElementById("status").textContent];
      WaffleDocViews.close(tab);
      H.historyGo(-1);
      const back = H.project().name === home, mine = H.project().library.find(d => d.symbol), redo = H.undoSteps().future.length;
      draft(mine);
      H.historyGo(1);
      held.push(back, H.project().name === home && H.undoSteps().future.length === redo, WaffleDocViews.isOpen("symbol-editor:" + mine.id));
      WaffleDocViews.close("symbol-editor:" + mine.id);
      return held;
    }), ["Draft control", true, true, "Kept the current project.", true, true, true], "an editor tab's draft holds an undo or redo across an Open");

    await page.evaluate(() => {
      const H = WaffleNavHost;
      return H.selectDocument(H.project().documents.find(d => d.kind === "pcb").id);
    });
    await page.locator("#layer-tabs .layer-tab").first().waitFor({state:"attached"});
    const closeProject = async answer => {
      await rightClick(".project-tree > summary");
      await menu().locator(".nav-menu-item", {hasText: "Close project"}).click();
      const ask = page.locator("dialog.close-project-dialog[open]");
      await ask.waitFor();
      assert.deepEqual(await ask.locator("button").allInnerTexts(), ["Don’t save", "Cancel", "Save"]);
      await ask.getByRole("button", {name: answer, exact: true}).click();
    };
    const historySize = () => page.evaluate(() => {
      const {history, future} = WaffleNavHost.undoSteps();
      return [history.length, future.length, WaffleUndoStore.stats().branches];
    });
    const mirrorHistory = () => page.evaluate(() => {
      const old = globalThis.WaffleProjectWindowClient, commands = [];
      globalThis.WaffleProjectWindowClient = {isMirror:() => true, forward:kind => {
        commands.push(kind);
        return Promise.resolve(true);
      }};
      try {
        WaffleNavHost.historyGo(-1);
        WaffleNavHost.historyGo(1);
        return commands;
      } finally {
        globalThis.WaffleProjectWindowClient = old;
      }
    });
    const retained = await historySize();
    assert.ok(retained[0] > 0, "the loaded design has undo history");
    assert.deepEqual(await mirrorHistory(), ["undo", "redo"], "an open mirror still routes history commands to its primary editor");
    await closeProject("Cancel");
    assert.deepEqual(await page.evaluate(() => [WaffleNavHost.isStarter(), WaffleNavHost.isDirty(), WaffleNavHost.project().name]), [false, true, "Sensor interface"], "Cancel keeps the project");
    assert.deepEqual(await historySize(), retained, "Cancel keeps the workspace history");
    await closeProject("Don’t save");
    await page.waitForFunction(() => WaffleNavHost.isStarter() && WaffleStartPage.isOpen());
    assert.ok(await page.evaluate(() => !WaffleNavHost.isDirty() && WaffleNavHost.project().documents.every(d => !d.items.length) && document.title === "Waffle"),
      "Don't Save returns to Home with an empty workspace");
    assert.deepEqual(await historySize(), [0, 0, 0], "Close project retires undo, redo and alternate branches");
    assert.equal(await page.locator("#layer-tabs .layer-tab").count(), 0, "Close removes the old PCB tab handlers");
    assert.deepEqual(await page.evaluate(() => {
      const H = WaffleNavHost;
      H.historyGo(-1);
      return [H.isStarter(), H.project().documents.every(d => !d.items.length), WaffleUndoStore.stats().records];
    }), [true, true, 0], "Undo cannot resurrect the discarded project");
    assert.deepEqual(await mirrorHistory(), [], "a mirror at Home cannot forward Undo or Redo to its primary editor");
    await page.clock.runFor(2600);
    assert.equal(await page.evaluate(() => WaffleAutosave.stats().pending), false, "the empty window leaves no autosave behind");

    // ---- 3. An Altium .PrjPcb alone: the browser asks for its folder, then opens the listed documents.
    const pick = page.waitForEvent("filechooser");
    await page.getByRole("button", {name: "Import from Altium or KiCad…"}).click();
    await (await pick).setFiles(path.join(ALTIUM, "PCB-PiDP11IOExpander.PrjPcb"));
    const ask = page.locator("dialog[open]", {hasText: "Open Altium project"});
    await ask.waitFor();
    assert.match(await ask.textContent(), /Choose the folder containing PCB-PiDP11IOExpander\.PrjPcb/);
    const folder = page.waitForEvent("filechooser");
    await ask.getByRole("button", {name: "Choose folder…"}).click();
    await (await folder).setFiles(ALTIUM);
    await page.waitForFunction(() => WaffleNavHost.project().name === "PCB-PiDP11IOExpander", null, {timeout: 60000});
    const kinds = await page.evaluate(() => WaffleNavHost.project().documents.map(d => d.kind + ":" + (d.items.length > 0)));
    assert.deepEqual(kinds.sort(), ["pcb:true", "schematic:true"], "the listed SchDoc and PcbDoc open as one project");

    assert.deepEqual(errors, []);
  } finally { await context.close(); }

  const touch = await browser.newContext({viewport:{width:360,height:550},isMobile:true,hasTouch:true,reducedMotion:"reduce"});
  try {
    const mobile = await touch.newPage();
    mobile.setDefaultTimeout(8000);
    await mobile.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    const home = mobile.locator(".sp-dialog[open]");
    await home.getByRole("heading",{name:"Welcome to Waffle",exact:true}).waitFor();
    const importAction=home.locator('[data-start-action="import"]');
    await importAction.tap({trial:true});
    assert.ok(await importAction.evaluate(node=>{
      const {width,height}=node.getBoundingClientRect();
      return width>=44&&height>=44;
    }),"the stock Import action is reachable by touch");
    await home.locator('[data-start-action="customise"]').tap();
    await home.locator(".wl-panel").waitFor();
    const step = home.locator(".wl-step.wl-open");
    const actions = step.locator(".wl-step-foot");
    const first = await step.getAttribute("data-step");
    await actions.evaluate(footer => footer.scrollIntoView({block:"center",inline:"nearest"}));
    for (const name of ["Skip", "Next"]) {
      const button = actions.getByRole("button",{name,exact:true});
      assert.ok(await button.evaluate(node => {
        const rect = node.getBoundingClientRect(), view = visualViewport;
        return rect.width >= 44 && rect.height >= 44 && rect.left >= view.offsetLeft
          && rect.right <= view.offsetLeft + view.width && rect.top >= view.offsetTop
          && rect.bottom <= view.offsetTop + view.height;
      }), name + " fits the visible touch viewport");
      await button.tap({trial:true});
    }
    await actions.getByRole("button",{name:"Next",exact:true}).tap();
    const second = await step.getAttribute("data-step");
    assert.notEqual(second, first, "Next advances using a real touch event");
    await actions.getByRole("button",{name:"Skip",exact:true}).tap();
    assert.notEqual(await step.getAttribute("data-step"), second, "Skip advances using a real touch event");
    await home.getByRole("button",{name:"Finish setup",exact:true}).tap();
    await home.locator(".sp-card").first().waitFor();
    const close = home.getByRole("button",{name:"Continue to editor",exact:true});
    await close.scrollIntoViewIfNeeded();
    const box = await close.boundingBox();
    assert.deepEqual([box.width,box.height],[24,24]);
    await mobile.touchscreen.tap(box.x+box.width+5,box.y+box.height/2);
    await home.waitFor({state:"hidden"});
  } finally { await touch.close(); }
  console.log("PASS browser Home and Get set up, touch navigation, context menus, Projects actions and Altium .PrjPcb folders");
};
