"use strict";
// The keyboard after a click on the frame (tools, status bar, quick access, menu bar, document, dock, pane and layer tabs, the bar
// of the 3D view): with a part selected each control is clicked with the mouse, a menu or popover it opened is closed with
// Escape, and Space and Delete then reach the drawing and never a button or a tab. What a click opens keeps the keyboard, and
// so does a control reached with the keyboard or pressed by a screen reader. A prompt selects its first one-line field.
// Run: node tests/editor/browser-frame-focus.cjs (NODE_PATH for Playwright Core). ONLY=<text> runs the checks whose name contains it.
const assert = require("node:assert/strict"), path = require("node:path");
const {pathToFileURL} = require("node:url");
const PADS = [["1", -1], ["2", 1]].map(([number, x]) => ({number, name: number, x, y: 0, w: .8, h: 1, shape: "rect", layer: "Top"}));
const DEF = {id: "r", name: "R", prefix: "R", value: "", symbol: {pins: PADS.map((p, k) => ({number: p.number, name: p.number, x: k * 10.16 - 5.08, y: 0})), shapes: [{kind: "path", points: [[-2.54, 0], [2.54, 0]]}]}, footprint: {pads: PADS, shapes: []}};
// The bars of the frame that each view clicks: all of them on a board, then those that differ.
const FRAME = {board: ".appbar,.editor-tabbar,.dock-tabs,.active-bar,.layer-bar,.statusbar", sheet: ".active-bar,.statusbar", split: ".editor-tabbar,.pane-tabs,.active-bar", "3d": ".editor-tabbar,.v3d-bar,.layer-bar"};

(async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"}), failures = [], errors = [];
  let checks = 0, clicked = 0;
  try {
    const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
    page.on("pageerror", e => errors.push(e.stack)); page.setDefaultTimeout(6000);
    await page.addInitScript(() => localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.startPage": "never"}})));
    await page.goto(pathToFileURL(process.env.WAFFLE_APP || path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    const run = (f, a) => page.evaluate(f, a), wait = (ms = 60) => page.waitForTimeout(ms), key = async k => { await page.keyboard.press(k); await wait(); };
    // The first layout, kept: a check may close a panel. And the clicks that a key makes, which have no detail.
    await run(async () => { await WaffleLazy.need(["WaffleContextMenu", "WaffleDock"]); globalThis.layout = WaffleDock.current(); globalThis.keyClicks = []; addEventListener("click", e => { if (e.isTrusted && !e.detail) keyClicks.push(e.target.closest("button,summary")?.textContent.trim()); }, true); });
    const reset = async (view = "", kind = "pcb") => {
      await page.mouse.move(700, 600);
      await run(async ({def, view, kind}) => {
        const h = WaffleNavHost; for (let n = 0; n < 4; n++) h.executeKey("escape");
        document.querySelectorAll("dialog[open]").forEach(d => d.close()); WaffleWorkbench.dismiss(); WaffleContextMenu.close(false); globalThis.WaffleToolSurface?.get("agent")?.close(); // it stays with another project
        WaffleDock.apply(structuredClone(layout), {quiet: true}); if (h.panes().length > 1 && view !== "split") h.act("split-close");
        const p = Waffle.project("Focus", [def]);
        for (const d of p.documents) { d.grid = 1; d.items = [{id: d.kind, kind: "part", def: "r", ref: "R1", value: "", link: "a", x: 20, y: 20, angle: 0, pinNets: {}, ...(d.kind === "pcb" && {layer: "Top"})}]; if (d.kind === "pcb") d.outline = [[0, 0], [60, 0], [60, 40], [0, 40]]; }
        await h.replaceProject(p, {force: true, copy: true, dirty: false}); h.selectDocument(h.project().documents.find(d => d.kind === kind).id); h.setTool("select"); h.view().restoreCamera({...h.view().camera(), cx: 30, cy: 20, scale: 14});
        if (view === "split" && h.panes().length < 2) h.act("split-right");
      }, {def: DEF, view, kind});
      if (view === "3d") { await wait(); await run(() => WaffleNavHost.act("view-3d")); await page.locator(".v3d-bar button:visible").nth(8).waitFor(); } if (/split|3d/.test(view)) await wait(400);
      await run(kind => { const h = WaffleNavHost; if (h.panes().length > 1) h.panes()[0].canvas.focus(); WaffleShell.focusEditor(); h.select([kind], kind); keyClicks.length = 0; }, kind); await wait();
    };
    const at = () => run(() => { const n = document.activeElement; if (!n || n === document.body) return "nothing"; if (n.matches(".v3d-canvas,.split-pane > canvas")) return "drawing"; return (n.closest("[role=menu]") ? "menu " : n.closest("dialog,[role=dialog]") ? "dialog " : "") + n.tagName + " " + (n.getAttribute("aria-label") || n.textContent.trim()).slice(0, 30); });
    // What a key pressed on the frame would change: open documents, panels and views.
    const around = () => run(() => { const seen = s => [...document.querySelectorAll(s)].filter(n => n.getClientRects().length).map(n => n.textContent.trim()).join(); return [seen(".document-tab"), seen(".dock-tab"), seen(".nav-menu,.work-menu[open],dialog[open],[role=dialog]"), keyClicks.join()]; });
    // A tab that was closed may still be on its way out.
    const settled = async () => { for (let was = await around(), same = 0; ; was = await around()) { await wait(50); same = String(await around()) === String(was) ? same + 1 : 0; if (same === 3) return was; } };
    const drawing = async where => {
      assert.equal(await at(), "drawing", where); const was = await settled();
      await key("Space"); await key("Delete"); const now = await around(); assert.deepEqual(now, was, where + ": Space and Delete changed " + was.join(" / ") + " to " + now.join(" / ")); assert.equal(await at(), "drawing", where + ", after the keys");
    };
    const parts = () => run(() => WaffleNavHost.doc().items.length);
    const press = async (locator, {left, ...options} = {}) => { const b = await locator.boundingBox(); await page.mouse.click(b.x + (left || b.width / 2), b.y + b.height / 2, options); await wait(150); };
    const check = async (name, f) => { if (process.env.ONLY && !name.includes(process.env.ONLY)) return; checks++; try { await f(); } catch (e) { failures.push(name + ": " + e.message); } };

    for (const [view, bars] of Object.entries(FRAME)) await check("every control " + view, async () => {
      const setup = () => reset(view, view === "sheet" ? "schematic" : "pcb"), controls = ":is(" + bars + ") :is(button,summary):not(.menu-items *,:disabled)"; await setup(); const names = await run(controls => [...document.querySelectorAll(controls)].filter(n => n.getClientRects().length).map(n => n.getAttribute("aria-label") || n.textContent.trim()), controls), wrong = [], pressed = new Set();
      assert.ok(names.length > (view === "board" ? 45 : 12), names.length + " controls");
      for (const i of names.keys()) {
        await setup(); const node = await page.evaluateHandle(([controls, i]) => [...document.querySelectorAll(controls)].filter(n => n.getClientRects().length)[i], [controls, i]);
        if (!await node.evaluate(n => !!n && !n.disabled)) continue;
        const name = await node.evaluate(n => n.getAttribute("aria-label") || n.textContent.trim());
        await press(node.asElement()); clicked++; pressed.add(name); if (/^(Save|Undo|History)$/.test(name)) await wait(900); // these finish their work later
        try {
          let now = await at();
          // An open menu (the title of the menu bar holds the keyboard for it), a dialog or a popover: Escape gives the keyboard back.
          if (await run(() => { const n = document.activeElement; return !!n.closest("[role=menu],dialog,[role=dialog],.work-menu[open]"); })) { await key("Escape"); await wait(120); now = await at(); await drawing(now === "drawing" ? "Escape" : "Escape gives the keyboard to " + now); }
          else if (now === "drawing") await drawing("click");
          else assert.ok(await run(() => !!document.activeElement.closest("[data-dock-panel],.document-view,.doc-view")), "the keyboard is at " + now); // a panel or a view that the click opened to work in
        } catch (e) { wrong.push(name + ": " + e.message.split("\n")[0]); }
      }
      assert.deepEqual(wrong, []); const missed = names.filter(n => !pressed.has(n));
      assert.ok(missed.length < 3, "never clicked: " + missed.join()); // (a label may say a state)
    });

    const docTab = kind => page.locator('#document-tabs [data-kind="' + kind + '"]'), dockTab = id => page.locator('[data-dock-tab="' + id + '"]');
    await check("document tab", async () => {
      await reset(); await press(docTab("schematic"), {left: 40}); await press(docTab("pcb"), {left: 40}); await run(() => WaffleNavHost.select(["pcb"], "pcb"));
      await key("Space"); assert.equal(await run(() => WaffleNavHost.doc().items[0].angle % 180), 90, "Space turns the part"); await key("Delete");
      assert.equal(await parts(), 0, "Delete deletes the part"); assert.equal(await page.locator("#document-tabs [data-tab]:visible").count(), 2, "both documents are open");
      await reset(); await press(docTab("pcb"), {left: 40, clickCount: 2}); await drawing("double click");
      await reset(); await press(docTab("schematic"), {button: "middle"}); assert.equal(await docTab("schematic").isVisible(), false, "a middle click closes"); await drawing("middle click");
      await reset(); await docTab("pcb").hover(); await press(docTab("pcb").locator(".document-tab-close")); await wait(150); assert.equal(await docTab("pcb").isVisible(), false, "× closes"); await drawing("×");
    });
    await check("menus", async () => {
      for (const [name, open] of Object.entries({
        "document tab": () => press(docTab("pcb"), {button: "right"}), "layer tab": () => press(page.locator("#layer-tabs button").nth(1), {button: "right"}), "status bar": () => press(page.locator("#status-problems"), {button: "right"}),
        "tool, right-click": () => press(page.locator('#tools [data-action="route"]'), {button: "right"}),
        "tool, held": async () => { const b = await page.locator('#tools [data-action="route"]').boundingBox(); await page.mouse.move(b.x + 10, b.y + 10); await page.mouse.down(); await wait(600); await page.mouse.up(); await wait(150); }})) {
        await reset(); await open(); assert.match(await at(), /^menu /, name + " opens a menu"); await key("Escape"); await wait(100); await drawing(name + ", Escape");
      }
      // The second press on a title closes its menu, and so does an item, chosen with the mouse or with a key.
      const view = page.locator('.work-menu[data-menu="view"]'), title = view.locator(":scope > summary"), grid = page.locator("#status-grid-menu"), item = grid.locator('[data-action="grid"]');
      await reset(); await press(title); await press(title); await drawing("menu title, twice");
      await reset(); await press(grid.locator("summary")); await press(item); await drawing("menu item");
      await reset(); await press(page.locator('.work-menu[data-menu="edit"] > summary')); await title.hover(); await wait(); assert.ok(await view.evaluate(n => n.open)); await key("Escape"); await drawing("the menu beside it");
      await reset(); await press(page.locator(".layer-menu-button")); await press(page.locator(".nav-menu [role=menuitemradio]").nth(1)); await drawing("item of the layer menu");
    });
    await check("keyboard and screen reader", async () => {
      const on = async (locator, how, where) => { await how(); await wait(150); assert.ok(await locator.evaluate(n => n === document.activeElement), where + " keeps the keyboard, not " + await at()); };
      const zoom = page.locator('.statusbar [data-action="zoom-in"]'), layer = page.locator("#layer-tabs button").nth(1), title = page.locator('.work-menu[data-menu="view"] > summary'), layers = page.locator(".layer-menu-button");
      await reset(); await press(zoom); // a click before it changes nothing
      for (const [name, control] of Object.entries({zoom, layer, document: docTab("schematic"), dock: dockTab("components")})) {
        await control.focus(); await on(control, () => control.evaluate(n => n.click()), name + ", pressed without a pointer");
      }
      await zoom.focus(); await on(zoom, () => key("Enter"), "Enter on a status button");
      for (const [name, control, open] of [["menu title", title, "Enter"], ["layer menu", layers, "Enter"], ["tab menu", dockTab("components"), ""], ["document menu", docTab("pcb"), "Shift+F10"]]) {
        if (!open) continue; await reset(); await control.focus(); await key(open); await wait(150); assert.match(await at(), /^menu /, name + " opens"); await on(control, () => key("Escape"), name);
      }
      await reset(); await docTab("pcb").focus(); await key("Delete"); await wait(150); assert.equal(await parts(), 1, "Delete on a tab leaves the part"); assert.equal(await docTab("pcb").isVisible(), false, "and closes the document");
      await reset(); await dockTab("components").focus(); await key("Delete"); await wait(150); assert.equal(await dockTab("components").count(), 0, "Delete on a panel's tab closes the panel");
    });
    await check("panels, fields and views", async () => {
      await reset(); await run(() => WaffleNavHost.act("show-problems")); await wait(500);
      const field = page.locator('[data-dock-panel="messages"] input').first(); await press(field); await page.keyboard.type("ab"); assert.equal(await field.inputValue(), "ab", "a field keeps the keyboard");
      await press(page.locator('.dock-panel [role=tab]:visible, [data-dock-panel="messages"] [role=tab]').nth(1)); assert.notEqual(await at(), "drawing", "a control in a panel keeps it");
      await reset(); await press(page.locator('#tools [data-action="library"]')); await wait(300); await page.keyboard.type("r"); assert.match(await at(), /INPUT/, "the search that a tool opens has the keyboard");
      // A view over the drawing: its tab gives the keyboard to the view, and Delete does not close it.
      await reset(); await run(() => WaffleNavHost.act("project-history")); const tab = page.locator('.view-tab[data-view="history"]'); await tab.waitFor();
      const inView = () => run(() => !!document.activeElement.closest("#doc-view-history")); while (!await inView()) await wait(); await wait(300);
      await press(tab, {left: 40}); assert.ok(await inView(), "the shown view, not " + await at()); await press(docTab("pcb"), {left: 40}); assert.equal(await at(), "drawing"); await press(tab, {left: 40}); assert.ok(await inView(), "the view shown again, not " + await at());
      await key("Delete"); assert.equal(await tab.count(), 1, "Delete leaves the view open"); await press(tab.locator(".view-tab-close")); await tab.waitFor({state: "detached"}); await drawing("× of a view");
    });
    await check("the Library's tab", async () => {
      await reset(); await run(() => WaffleNavHost.act("library-workspace")); const tab = page.locator('.view-tab[data-view="library"]'), split = page.locator('.doc-view:visible [role=separator]').first(); await split.waitFor(); await wait(300);
      const width = await split.getAttribute("aria-valuenow"); await press(tab, {left: 40});
      assert.ok(await run(() => { const n = document.activeElement; return !!n.closest(".doc-view") && !n.matches("[role=separator]"); }), "the keyboard is at " + await at()); await key("ArrowRight"); await key("ArrowRight");
      assert.equal(await split.getAttribute("aria-valuenow"), width, "the arrows leave the panes as they are"); await press(tab.locator(".view-tab-close")); await tab.waitFor({state: "detached"});
    });
    await check("channel tabs", async () => {
      await reset("", "schematic"); await run(async () => {
        const h = WaffleNavHost, p = structuredClone(h.project()), child = p.documents.find(d => d.kind === "schematic"), top = Waffle.sheet("schematic", "Top"); await WaffleLazy.need("WaffleChannelTabs"); p.documents.unshift(top);
        top.items.push(WaffleSchObjects.make("sheetsymbol", [40, 0], {name: "Repeat(CH,1,2)", sheet: child.id})); await h.replaceProject(p, {force: true, copy: true, dirty: false}); h.selectDocument(child.id); h.select(["schematic"], "schematic");
      });
      const tab = page.locator("#channel-tab-bar [role=tab]", {hasText: "CH1"}); await tab.waitFor(); await press(tab); assert.ok(await run(() => { const h = WaffleNavHost; return WaffleChannelTabs.activeInstance(h, h.doc().id); }), "the tab was pressed"); await drawing("channel tab");
    });
    await check("the list of variants", async () => {
      await reset(); await run(async () => { const h = WaffleNavHost, p = structuredClone(h.project()); p.variants = [{id: "lite", name: "Lite", parts: {}}]; await WaffleLazy.need("WaffleVariants"); await h.replaceProject(p, {force: true, copy: true, dirty: false}); h.selectDocument(h.project().documents.find(d => d.kind === "pcb").id); h.select(["pcb"], "pcb"); h.canvas().focus(); });
      const select = page.locator(".variant-switch select"), list = page.locator(".ui-select-list"); await select.waitFor();
      const open = async how => { await how(); await list.waitFor(); assert.match(await at(), /Active assembly variant/, "the open list has the keyboard"); };
      await open(() => press(select)); await key("Escape"); await drawing("the list, Escape");
      await open(() => press(select)); await press(list.locator("[role=option]", {hasText: "Lite"})); assert.equal(await select.inputValue(), "lite"); await drawing("the list, chosen");
      await select.focus(); await open(() => key("Space")); await key("Enter"); assert.equal(await run(() => document.activeElement.tagName), "SELECT", "opened with a key, the field keeps it");
    });
    await check("the + on the drawing", async () => {
      const add = page.locator("#editor-panes > .palette-insert-launch"), palette = page.locator("#palette[open]");
      await reset(); await add.evaluate(n => { n.style.display = "grid"; }); await press(add); await palette.waitFor(); await key("Escape"); await palette.waitFor({state: "detached"}); await drawing("+, Escape");
      await add.focus(); await key("Enter"); await palette.waitFor(); await key("Escape"); await palette.waitFor({state: "detached"}); assert.ok(await add.evaluate(n => n === document.activeElement), "with a key, + keeps it"); await add.evaluate(n => { n.style.display = ""; });
    });
    // The bars of the library editors stand around a drawing too: after a click there the keys reach it.
    await check("library editors", async () => {
      for (const [kind, tool, other] of [["Footprint", "pad", ["Layers", "2D"]], ["Symbol", "pin", []]]) {
        await reset(); await run(async ({def, kind}) => { const h = WaffleNavHost; await WaffleLazy.need("WaffleLibraryPanelUI"); globalThis.ed = WaffleLibraryPanelUI["open" + kind + "Editor"]({currentProject: h.project, edit: h.edit, info: h.info}, def); }, {def: DEF, kind});
        const dialog = page.locator("dialog.shell-dialog[open]"), button = id => dialog.locator('[data-tool="' + id + '"]'), canvas = dialog.locator("canvas").first(); await button(tool).waitFor(); await wait(400);
        const has = () => canvas.evaluate(n => n === document.activeElement), angles = () => run(kind => { return kind === "Footprint" ? ed.draft.footprint.pads.map(p => p.angle || 0) : ed.model.pins.map(p => p.orientation || "left"); }, kind);
        const box = await canvas.boundingBox(), mid = [box.x + box.width * .5, box.y + box.height * .3];
        await press(button(tool)); assert.ok(await has(), kind + ": a tool gives the keyboard to the drawing, not to " + await at());
        await page.mouse.move(...mid); await key("Space"); await page.mouse.click(...mid); await wait(150); const placed = await angles(); assert.equal(placed.length, 3, kind); assert.notEqual(placed[2], placed[0], kind + ": Space turns what is in the hand"); await key("Escape");
        for (const name of other) { await press(dialog.locator("[data-drawing-bar] :is(button,summary)").filter({hasText: new RegExp("^" + name + "$")})); assert.ok(await has(), name + ": the keyboard is at " + await at()); }
        if (kind === "Footprint") {
          await press(dialog.locator(".fe-layers-list label").first()); assert.ok(await has(), "a layer's box: the keyboard is at " + await at()); await press(dialog.locator(".fe-layers-list input").first()); assert.ok(await has(), "a layer's box");
          await press(dialog.getByLabel("Grid", {exact: true})); await key("Escape"); assert.ok(await has(), "a list, closed: the keyboard is at " + await at());
          // After a click on a view the drawing that is shown has the keyboard, so Undo works there; a button pressed with a key keeps it.
          const pads = () => run(() => ed.draft.footprint.pads.length), views = name => dialog.locator(".fe-status button").filter({hasText: new RegExp("^" + name + "$")});
          const view = async name => { await press(views(name)); assert.ok(await run(() => { const n = document.activeElement; return n.localName === "canvas" && n.getClientRects().length > 0; }), name + ": the keyboard is at " + await at()); };
          for (const [from, to] of [["2D", "3D"], ["3D", "2D"], ["3D", "Split 3D"], ["Split 3D", "3D"]]) {
            await view(from); const n = await pads(); await run(() => ed.change(() => { ed.draft.footprint.pads.length = 1; })); assert.equal(await pads(), 1); await view(to); await key("ControlOrMeta+z"); assert.equal(await pads(), n, "Undo after " + from + ", " + to);
          }
          await views("2D").focus(); await key("Enter"); assert.ok(await views("2D").evaluate(n => n === document.activeElement), "with a key, the button keeps it"); await view("2D");
        }
        // Tab stays on the drawing while an outline is unfinished, and moves on from the inspector and the tools.
        await press(button("polygon")); for (const x of [.3, .4]) await page.mouse.click(box.x + box.width * x, box.y + box.height * .3); await key("Tab"); assert.ok(await has(), kind + ": Tab in an outline gives the keyboard to " + await at());
        for (const from of [button("polygon"), dialog.locator(".ed-props input:visible").first()]) {
          await from.focus();
          for (let n = 0; n < 8 && !await has(); n++) { const was = await page.evaluateHandle(() => document.activeElement); await key("Tab"); assert.equal(await was.evaluate(n => n === document.activeElement), false, kind + ": Tab stops at " + await at()); }
        }
        await canvas.focus(); await key("Escape"); await key("Escape");
        // Held Pan after a click on Select moves the view and not the pads; Tab in a drag leaves the keyboard where it is.
        await key("ControlOrMeta+a"); await press(button("select")); const drawn = () => run(() => JSON.stringify(ed.model || ed.draft.footprint)), before = await drawn(), pan = async (x, y, held) => { await page.mouse.move(x, y); if (held) await page.keyboard.down("Space"); await page.mouse.down(); await page.mouse.move(x + 40, y + 30, {steps: 5}); };
        await pan(...mid, true); await page.mouse.up(); await page.keyboard.up("Space"); await wait(); assert.equal(await drawn(), before, kind + ": Space held pans");
        await pan(mid[0] + 40, mid[1] + 30, false); await key("Tab"); assert.ok(await has(), kind + ": Tab in a drag gives the keyboard to " + await at()); await key("Escape"); await page.mouse.up(); assert.equal(await drawn(), before);
        await key("Tab"); assert.equal(await has(), false, "at rest Tab moves on");
        await button("select").focus(); await key("Enter"); assert.ok(await button("select").evaluate(n => n === document.activeElement), "a tool pressed with a key keeps the keyboard");
      }
    });
    // No click follows a press that ends somewhere else.
    await check("released off the control", async () => {
      const drag = async (locator, dx, dy) => { const b = await locator.boundingBox(), x = b.x + b.width / 2, y = b.y + b.height / 2; await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + dx, y + dy, {steps: 6}); await page.mouse.up(); await wait(200); };
      await reset(); await drag(dockTab("properties"), 110, 0); await drawing("a panel's tab, dragged along its strip");
      await reset(); await drag(page.locator('#tools [data-action="route"]'), 0, 200); assert.equal(await run(() => WaffleNavHost.tool()), "select"); await drawing("a tool");
      await reset(); await drag(page.locator('.statusbar [data-action="zoom-in"]'), 0, -200); await drawing("a status button");
      await reset(); await drag(page.locator("#document-tabs [role=tab][aria-selected=true]").first(), 7, 0); await drawing("a document's tab, slipped on");
    });
    await check("Follow, with a key", async () => {
      await reset("split"); await run(() => { const h = WaffleNavHost; h.panes()[1].canvas.focus(); h.selectDocument(h.project().documents.find(d => d.kind === "schematic").id); h.panes()[0].canvas.focus(); }); const follow = page.locator(".pane-follow:visible"); await follow.waitFor(); const was = await follow.getAttribute("aria-pressed");
      await follow.focus(); await key("Enter"); assert.notEqual(await follow.getAttribute("aria-pressed"), was); assert.ok(await follow.evaluate(n => n === document.activeElement), "it keeps the keyboard");
      const pane = () => run(() => WaffleNavHost.panes().findIndex(p => p.active)), active = await pane(); await press(follow); assert.equal(await follow.getAttribute("aria-pressed"), was); assert.equal(await pane(), active); assert.equal(await at(), "drawing");
    });
    await check("prompt", async () => {
      for (const [action, field] of [["sch-text", "Text"], ["sch-sheet-symbol", "Designator"]]) {
        await reset("", "schematic"); await run(a => { WaffleNavHost.act(a); }, action); await page.locator("dialog.sch-ask[open]").waitFor(); await wait(100);
        await page.keyboard.type("wave"); assert.equal(await page.locator("dialog.sch-ask").getByLabel(field, {exact: true}).inputValue(), "wave", action + ": typing replaces the text"); await key("Escape");
      }
    });
    assert.deepEqual(failures, []); assert.deepEqual(errors, []);
    console.log("PASS " + checks + " checks of the keyboard after a click, " + clicked + " controls of the frame clicked.");
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
