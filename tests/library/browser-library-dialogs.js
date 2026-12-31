"use strict";
// The Library panel's dialogs on the one builder (docs/ui-library.md › Dialogs): each one's primary does its work and
// nothing else, its dismiss leaves the data alone, its footer ends in the primary, and its lists and pickers work from
// the keyboard. Related components, Replace, Add alternate footprint, Check library, Library sources, Save to a library,
// Update parts from, KiCad 3D model folders, Symbol styles and the parameter filters popover.
const assert = require("node:assert/strict"), path = require("node:path"), {pathToFileURL} = require("node:url");

module.exports = async function libraryDialogs(browser) {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}}), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(6000);
  const dialog = name => page.getByRole("dialog", {name, exact: typeof name === "string"});
  const button = (scope, name) => scope.getByRole("button", {name, exact: true});
  const focused = () => page.evaluate(() => document.activeElement?.getAttribute("aria-label") || document.activeElement?.textContent?.trim() || document.activeElement?.tagName);
  // The footer's end group, in order, with each button's face: the primary is always last.
  const footer = target => target.locator(".ui-split-foot-end > button").evaluateAll(nodes => nodes.map(b => b.textContent.trim() + (b.dataset.variant === "primary" ? "*" : "")));
  const closed = target => target.waitFor({state: "detached"});
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => WaffleNavHost.project()?.name === "Sensor interface");
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleLibrary", "WaffleUIKit", "WaffleRelated", "WaffleSwap", "WaffleSymbols"]);
      const host = WaffleNavHost, sheet = host.documentRefs().find(d => d.kind === "schematic");
      await host.selectDocument(sheet.id);
      host.act("library-panel");
    });
    const panel = page.locator(".panel-library:visible");
    await panel.waitFor();
    const def = name => page.evaluate(name => JSON.parse(JSON.stringify(WaffleNavHost.project().library.find(d => d.name === name) || null)), name);
    const ctx = "WaffleLibraryPanelUI.mountPanel().ctx";

    // Related components: Add writes the entry and keeps the dialog open with "Added." on its status line; the trash
    // glyph removes it and the focus stays in the dialog; Close (Escape) adds nothing.
    await page.evaluate(() => { const r = WaffleNavHost.doc().items.find(i => i.kind === "part" && i.ref === "R1"); WaffleNavHost.select([r.id], r.id); WaffleNavHost.act("related-components"); });
    let target = dialog("Related components");
    assert.deepEqual(await footer(target), ["Close", "Add*"]);
    const resistor = (await page.evaluate(() => { const r = WaffleNavHost.doc().items.find(i => i.ref === "R1"); return WaffleNavHost.project().library.find(d => d.id === r.def).name; }));
    await target.getByRole("textbox", {name: "Manufacturer part number"}).fill("RC0603FR-0710KL");
    // Enter in a field or a select adds nothing and keeps the dialog open: Add is no default action, as on main.
    for (const field of [target.getByRole("textbox", {name: "Manufacturer part number"}), target.getByRole("combobox", {name: "Kind"}), target.getByRole("combobox", {name: "Library part", exact: true})]) {
      await field.focus();
      await page.keyboard.press("Enter");
      if (await page.locator(".ui-select-list").count()) await page.keyboard.press("Escape"); // a select's own list, if Enter opened it
      assert.equal(await target.isVisible(), true, "Enter keeps the dialog open");
    }
    assert.equal((await def(resistor)).related, undefined, "Enter adds nothing");
    await target.getByRole("textbox", {name: "Manufacturer", exact: true}).fill("Yageo");
    await target.getByRole("combobox", {name: "Kind"}).selectOption("associated");
    await target.getByRole("spinbutton", {name: "Quantity per part"}).fill("2");
    await button(target, "Add").click();
    await target.getByRole("status").filter({hasText: "Added."}).waitFor();
    assert.deepEqual((await def(resistor)).related, [{kind: "associated", mpn: "RC0603FR-0710KL", manufacturer: "Yageo", qty: 2}], "Add writes the entry");
    assert.equal(await target.getByRole("textbox", {name: "Manufacturer part number"}).inputValue(), "", "the form is cleared for the next entry");
    await target.getByRole("button", {name: /^Remove Yageo RC0603FR-0710KL × 2$/}).click();
    await target.getByRole("status").filter({hasText: "Removed."}).waitFor();
    assert.equal((await def(resistor)).related, undefined, "Remove takes the entry out");
    assert.equal(await page.evaluate(() => !!document.activeElement.closest("dialog[open]")), true, "after a removal the focus stays in the dialog");
    await target.getByRole("textbox", {name: "Manufacturer part number"}).fill("NOT-ADDED");
    await page.keyboard.press("Escape");
    await closed(target);
    assert.equal((await def(resistor)).related, undefined, "Escape (Close) adds nothing");
    console.log("PASS Related components: Add adds and stays open, the glyph removes, Close adds nothing");

    // Replace R1: a press selects, Replace replaces; Enter in the filter takes the first match; Cancel changes nothing.
    await page.evaluate(() => {
      const host = WaffleNavHost, r = host.doc().items.find(i => i.ref === "R1"), base = host.defs().get(r.def);
      for (const name of ["Bench resistor A", "Bench resistor B"]) { const copy = structuredClone(base); copy.id = "bench-" + name.at(-1); copy.name = name; host.edit(() => host.project().library.push(copy)); }
      host.select([r.id], r.id); host.act("swap-library");
    });
    target = dialog("Replace R1");
    assert.deepEqual(await footer(target), ["Cancel", "Replace*"]);
    const placedDef = () => page.evaluate(() => WaffleNavHost.doc().items.find(i => i.ref === "R1").def);
    const before = await placedDef();
    await target.getByRole("option").filter({hasText: "Bench resistor B"}).click();
    assert.equal(await placedDef(), before, "a press only selects");
    await button(target, "Cancel").click();
    await closed(target);
    assert.equal(await placedDef(), before, "Cancel replaces nothing");
    await page.evaluate(() => WaffleNavHost.act("swap-library"));
    target = dialog("Replace R1");
    // The filter hands the focus into the list with ArrowDown; the list is one tab stop; Enter on a row picks it.
    await target.getByRole("searchbox", {name: /^Filter /}).fill("Bench resistor");
    await page.keyboard.press("ArrowDown");
    assert.match(await page.evaluate(() => document.activeElement.textContent), /Bench resistor A/);
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Space");
    assert.match(await target.getByRole("option", {selected: true}).textContent(), /Bench resistor B/, "Space selects the focused row");
    assert.equal(await placedDef(), before, "selecting replaces nothing");
    await button(target, "Replace").click();
    await closed(target);
    assert.equal(await placedDef(), "bench-B", "Replace replaces R1 with the chosen part");
    // Enter on a row replaces with it, as on main (and as a double-click does).
    await page.evaluate(() => { const r = WaffleNavHost.doc().items.find(i => i.ref === "R1"); WaffleNavHost.select([r.id], r.id); WaffleNavHost.act("swap-library"); });
    target = dialog("Replace R1");
    await target.getByRole("searchbox", {name: /^Filter /}).fill("Bench resistor A");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await closed(target);
    assert.equal(await placedDef(), "bench-A", "Enter on a row replaces");
    await page.evaluate(() => { const r = WaffleNavHost.doc().items.find(i => i.ref === "R1"); WaffleNavHost.select([r.id], r.id); WaffleNavHost.act("swap-library"); });
    target = dialog("Replace R1");
    await target.getByRole("searchbox", {name: /^Filter /}).fill("Bench resistor B");
    await page.keyboard.press("Enter");
    await closed(target);
    assert.equal(await placedDef(), "bench-B", "Enter in the filter takes the first match");
    // The second caller: Choose footprint · R1 on the board, Use footprint; Enter on a row uses it.
    const boardDef = () => page.evaluate(() => WaffleNavHost.doc().items.find(i => i.ref === "R1").def);
    await page.evaluate(async () => { const h = WaffleNavHost; await h.selectDocument(h.documentRefs().find(d => d.kind === "pcb").id); const r = h.doc().items.find(i => i.ref === "R1"); h.select([r.id], r.id); h.act("swap-variant-pick"); });
    target = dialog("Choose footprint · R1");
    assert.deepEqual(await footer(target), ["Cancel", "Use footprint*"]);
    const was = await boardDef();
    await target.getByRole("searchbox", {name: /^Filter /}).fill("0402");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await closed(target);
    assert.match(await boardDef(), /@0402$/, "Enter on a row uses that footprint (was " + was + ")");
    console.log("PASS Replace: select then Replace, Enter in the filter takes the first match, Cancel replaces nothing");

    // Add alternate footprint to Resistor: the chosen footprint joins the component, as its default when ticked.
    // Start the next dialog immediately, before the dock has had a chance to repaint.
    const current = await page.evaluate(async () => {
      const h = WaffleNavHost, panel = WaffleLibraryPanelUI.mountPanel(), board = panel.ctx;
      await h.selectDocument(h.documentRefs().find(d => d.kind === "schematic").id);
      const sheet = panel.ctx;
      WaffleLibraryPanelUI.addAlternateFootprintDialog(sheet, h.project().library.find(d => d.name === "Resistor"));
      return [board.isCurrent(), sheet.isCurrent(), sheet.doc === h.doc()];
    });
    assert.deepEqual(current, [false, true, true], "only the new action has the active document's edit context");
    target = dialog("Add alternate footprint to Resistor");
    assert.deepEqual(await footer(target), ["Cancel", "Add footprint*"]);
    const choice = await target.getByRole("combobox", {name: "Footprint"}).evaluate(s => [...s.options].find(o => /^C_0603/.test(o.textContent)).value);
    await target.getByRole("combobox", {name: "Footprint"}).selectOption(choice);
    await target.getByRole("checkbox", {name: "Set as default footprint"}).check();
    await button(target, "Add footprint").click();
    await closed(target);
    const alternate = await def("Resistor");
    assert.ok(alternate.footprints?.some(f => f.name === "C_0603"), "the alternate footprint is added");
    assert.equal(alternate.activeFootprint, "C_0603", "Set as default footprint makes it the default");
    console.log("PASS Add alternate footprint: adds the chosen footprint as the default when ticked");

    // Check project library: the issues as rows, the counts on the status line, Close focused; the book shows the row's
    // component in the library and closes the dialog.
    await page.evaluate(ctx => WaffleLibraryPanelUI.checkLibrary(eval(ctx), null), ctx);
    target = dialog("Check project library");
    assert.deepEqual(await footer(target), ["Close*"]);
    assert.equal(await focused(), "Close");
    const issues = await page.evaluate(() => WaffleLibraryStore.health(WaffleNavHost.project().library, {project: WaffleNavHost.project()}).issues.length);
    const issueRows = target.getByRole("listbox", {name: "Issues"}).getByRole("option");
    assert.equal(await issueRows.count(), Math.min(500, issues));
    assert.match(await target.getByRole("status").textContent(), /^(\d+ (errors?|warnings?|notes?)( · )?)+ in \d+ components$/);
    // The list is one tab stop before Close; Enter on a row shows its component in the library.
    await page.keyboard.press("Shift+Tab");
    assert.match(await focused(), /^Show .+ in the library$/, "the first row's book is a tab stop");
    await page.keyboard.press("Shift+Tab");
    const name = await page.evaluate(() => document.activeElement.querySelector(".ui-row-title").textContent);
    await page.keyboard.press("Enter");
    await closed(target);
    await panel.locator('.lib-row[aria-selected="true"]').filter({hasText: name}).first().waitFor();
    await page.evaluate(ctx => WaffleLibraryPanelUI.checkLibrary(eval(ctx), null), ctx);
    target = dialog("Check project library");
    const book = target.getByRole("button", {name: /^Show .+ in the library$/}).nth(1), other = (await book.getAttribute("aria-label")).slice(5, -15);
    await book.click();
    await closed(target);
    await panel.locator('.lib-row[aria-selected="true"]').filter({hasText: other}).first().waitFor();
    console.log("PASS Check library: rows, counts, Close focused, the book reveals the component");

    // A read-only or stale command declines the edit without running its callback.
    const refused = await page.evaluate(async () => {
      const project = {...WaffleNavHost.project(), blobs: {unused: {stepText: "unused"}}};
      let attempts = 0;
      const messages = [], ctx = {project, edit() { attempts++; return false; }, info: message => messages.push(message)};
      const actions = WaffleLibraryDockUI.createActions({getCtx: () => ctx, project: () => project, render() {}});
      const marked = actions.setLifecycle(project.library[0], "obsolete");
      const d = WaffleLibraryPanelUI.checkLibrary(ctx, null);
      const before = d.textContent;
      [...d.querySelectorAll("button")].find(b => b.textContent.trim() === "Store 3D models once").click();
      await Promise.resolve();
      const unchanged = d.open && d.textContent === before;
      d.close();
      return {marked, attempts, unchanged, messages};
    });
    assert.deepEqual(refused, {marked: false, attempts: 2, unchanged: true, messages: []}, "no success or missing result after a refused library edit");

    // Library sources: New empty library adds a row and keeps the focus in the list; Remove asks, as no file holds it, and takes it out again.
    const sources = () => page.evaluate(() => WaffleLibrary.sourceStore.list().map(l => l.name));
    const count = (await sources()).length;
    await page.evaluate(() => WaffleNavHost.act("library-sources"));
    target = dialog("Library sources");
    assert.deepEqual((await footer(target)).at(-1), "Close*");
    assert.equal(await focused(), "Close", "the focus starts on the primary");
    await button(target, "New empty library").click();
    await target.getByRole("option").filter({hasText: "New library"}).first().waitFor();
    assert.equal((await sources()).length, count + 1, "New empty library adds a source");
    assert.equal(await page.evaluate(() => !!document.activeElement.closest('[role="listbox"]')), true, "the new row has the focus");
    const row = target.getByRole("option").filter({hasText: "New library"}).first();
    await row.focus();
    const removal = dialog("Remove the library New library?");
    await button(row, "Remove…").click();
    await button(removal, "Cancel").click();
    await closed(removal);
    assert.equal((await sources()).length, count + 1, "Cancel keeps the library");
    await row.focus();
    await button(row, "Remove…").click();
    await button(removal, "Remove").click();
    await page.waitForFunction(n => WaffleLibrary.sourceStore.list().length === n, count);
    assert.equal(await page.evaluate(() => !!document.activeElement.closest("dialog[open]")), true, "after Remove the focus stays in the dialog");
    await button(target, "Close").click();
    await closed(target);
    console.log("PASS Library sources: New empty library adds, Remove removes, the focus stays in the list");

    // Save to a library: a new library named in the dialog holds the component; the file goes to Export.
    let exported = null;
    await page.exposeFunction("libraryDialogsExport", (name, text) => { exported = {name, text}; });
    await page.evaluate(ctx => {
      const c = eval(ctx);
      c.exportFile = (name, text) => { window.libraryDialogsExport(name, text); return Promise.resolve(true); };
      WaffleLibraryPanelUI.panelApi().saveToLibraryDialog(c, WaffleNavHost.project().library.find(d => d.name === "Capacitor"));
    }, ctx);
    target = dialog("Save Capacitor to a library");
    assert.deepEqual(await footer(target), ["Cancel", "Save and export…*"]);
    await target.getByRole("combobox", {name: "Target library"}).selectOption("@new");
    await target.getByText("Adds Capacitor to a new library.").waitFor();
    await target.getByRole("textbox", {name: "New library name"}).fill("Bench parts");
    await button(target, "Save and export…").click();
    await closed(target);
    await page.waitForFunction(() => WaffleLibrary.sourceStore.list().some(l => l.name === "Bench parts"));
    for (let i = 0; !exported && i < 100; i++) await page.waitForTimeout(50);
    assert.ok(exported && /^Bench parts/.test(exported.name), "the new library is exported under its name: " + exported?.name);
    assert.equal(JSON.parse(exported.text).name, "Bench parts");
    console.log("PASS Save to a library: a new library holds the component and is exported");
    // A bottom part of an imported board is compared as the library has it, drawn for the top: saved and opened again, nothing changed.
    await page.evaluate(ctx => {
      const c = eval(ctx), project = WaffleNavHost.project(), pads = [["1", -2, -1.5], ["2", 3, .5]].map(([number, x, y]) => ({number, x, y, w: 1, h: .6, shape: "rect", layer: "Bottom"}));
      const def = {id: "imported-below", name: "Imported below", prefix: "U", value: "", category: "KiCad footprints", footprint: {name: "BELOW", pads, shapes: []}};
      project.library.push(def); project.documents.push({id: "imported-board", kind: "pcb", name: "Imported", outline: [], items: [{id: "ib", kind: "part", def: def.id, ref: "U9", value: "", x: 0, y: 0, angle: 0, layer: "Bottom", pinNets: {}}]});
      const list = WaffleLibrary.sourceStore.list(), bench = list.find(l => l.name === "Bench parts");
      WaffleLibrary.saveToLibrary(bench, def, project);
      if (!WaffleLibrary.sourceStore.save(list)) throw Error("not saved");
      window.libraryDialogsUndo = () => { project.library.pop(); project.documents.pop(); };
      WaffleLibraryPanelUI.panelApi().saveToLibraryDialog(c, def);
    }, ctx);
    target = dialog("Save Imported below to a library");
    await target.getByRole("combobox", {name: "Target library"}).selectOption({label: "Bench parts (2)"});
    await target.getByText("Changes to the library's copy").waitFor();
    assert.deepEqual(await target.getByRole("list", {name: "Changes"}).getByRole("listitem").allInnerTexts(), []);
    await button(target, "Cancel").click();
    await closed(target);
    await page.evaluate(() => window.libraryDialogsUndo());
    console.log("PASS Save to a library: an imported bottom footprint equals the entry made from it");

    // Library sources › Save… writes the source's file (Export), from the keyboard: the row, then Tab to Save….
    exported = null;
    await page.evaluate(ctx => WaffleLibraryPanelUI.manageLibraries(eval(ctx)), ctx);
    target = dialog("Library sources");
    await target.getByRole("option").filter({hasText: "Bench parts"}).focus();
    await page.keyboard.press("Tab");
    assert.equal(await focused(), "Save…");
    await page.keyboard.press("Enter");
    for (let i = 0; !exported && i < 100; i++) await page.waitForTimeout(50);
    assert.equal(exported?.name, "Bench parts.atrlib", "Save… exports the source under its file name");
    assert.equal(exported.text.slice(0, 1), "{");
    assert.equal(JSON.parse(exported.text).name, "Bench parts");
    await page.keyboard.press("Escape");
    await closed(target);
    console.log("PASS Library sources › Save…: the source's file, reached from the keyboard");

    // Update parts from: only the ticked copies follow.
    const picks = [];
    await page.exposeFunction("libraryDialogsPicks", ids => picks.push(ids));
    const copies = () => page.evaluate(() => { const lib = WaffleNavHost.project().library; WaffleLibraryPanelUI.panelApi().chooseCopies(lib.find(d => d.name === "Resistor"), [lib.find(d => d.name === "Bench resistor A"), lib.find(d => d.name === "Bench resistor B")], ids => window.libraryDialogsPicks(ids)); });
    await copies();
    target = dialog("Update parts from Resistor");
    assert.deepEqual(await footer(target), ["Cancel", "Update*"]);
    await target.getByRole("checkbox", {name: /^Bench resistor B/}).check();
    await button(target, "Update").click();
    await closed(target);
    await copies();
    await button(dialog("Update parts from Resistor"), "Cancel").click();
    await page.waitForFunction(() => true);
    assert.deepEqual(picks, [["bench-B"]], "Update passes only the ticked copy; Cancel passes nothing");
    console.log("PASS Update parts from: only ticked copies, Cancel does nothing");

    // KiCad 3D model folders: Choose folder… records the variable, upper-cased; each folder's glyph removes it.
    await page.evaluate(async () => {
      // The folder chooser stands in for the host's: the module is frozen, so the stub replaces it whole.
      const folders = new Map();
      window.modelCalls = [];
      globalThis.WaffleKiCadModels = {list: () => [...folders], choose: async key => { window.modelCalls.push(["choose", key]); folders.set(key, {name: "models-" + key}); return true; },
        remove: async key => { window.modelCalls.push(["remove", key]); folders.delete(key); }};
      (await WaffleLazy.need("WaffleLibrarySourcesUI")).modelFolders();
    });
    target = dialog("KiCad 3D model folders");
    assert.deepEqual(await footer(target), ["Close", "Choose folder…*"]);
    await target.getByRole("textbox", {name: "Path variable"}).fill("kicad10_3dmodel_dir");
    await button(target, "Choose folder…").click();
    await target.getByRole("listitem").filter({hasText: "KICAD10_3DMODEL_DIR"}).waitFor();
    await button(target, "Remove KICAD10_3DMODEL_DIR").click();
    await target.getByRole("listitem").waitFor({state: "detached"});
    assert.deepEqual(await page.evaluate(() => window.modelCalls), [["choose", "KICAD10_3DMODEL_DIR"], ["remove", "KICAD10_3DMODEL_DIR"]]);
    assert.equal(await focused(), "Path variable", "with no folder left the focus returns to the variable");
    await page.keyboard.press("Escape");
    await closed(target);
    console.log("PASS KiCad 3D model folders: Choose folder… with the variable, the glyph removes");

    // Symbol styles: Apply to project writes the chosen style; Cancel writes nothing.
    await page.evaluate(() => WaffleNavHost.act("symbols"));
    target = dialog("Symbol styles");
    assert.deepEqual(await footer(target), ["Cancel", "Apply to project*"]);
    await target.getByRole("combobox", {name: "Resistors"}).selectOption("iec");
    await button(target, "Cancel").click();
    await closed(target);
    assert.equal(await page.evaluate(() => WaffleNavHost.project().symbolPreferences?.resistor), undefined, "Cancel writes nothing");
    await page.evaluate(() => WaffleNavHost.act("symbols"));
    target = dialog("Symbol styles");
    await target.getByRole("combobox", {name: "Resistors"}).selectOption("iec");
    await target.getByRole("searchbox", {name: "Find a library symbol"}).fill("zzz");
    await page.keyboard.press("Enter");
    assert.equal(await target.isVisible(), true, "Enter in the filter does not apply");
    await target.getByText("No library symbols match “zzz”.").waitFor();
    await button(target, "Apply to project").click();
    await page.waitForFunction(() => WaffleNavHost.project().symbolPreferences?.resistor === "iec");
    await page.evaluate(() => document.querySelector("dialog[open]:not(.sp-dialog)")?.close());
    console.log("PASS Symbol styles: Apply writes, Cancel and Enter in the filter do not");

    // The parameter filters popover: the head is the title, Clear and ×; a value filters; Clear clears; × and Escape
    // close it and give the focus back to Filters.
    const filters = button(panel, "Filters");
    await filters.click();
    const pop = dialog("Filters");
    const rowsShown = () => panel.locator(".lib-row").count();
    const all = await rowsShown();
    await pop.getByRole("checkbox", {name: "Released"}).check();
    await page.waitForFunction(n => document.querySelectorAll(".panel-library .lib-row").length < n, all);
    await button(pop, "Clear").click();
    await page.waitForFunction(n => document.querySelectorAll(".panel-library .lib-row").length === n, all);
    await button(pop, "Close Filters").click();
    await pop.waitFor({state: "detached"});
    const onFilters = () => page.evaluate(() => document.activeElement.matches(".lib-facet-trigger"));
    assert.equal(await onFilters(), true, "the × gives the focus back to Filters");
    await filters.click();
    await pop.waitFor();
    // A press in a dialog opened over it is the dialog's.
    await page.evaluate(() => { const d = document.createElement("dialog"); d.id = "over-filters"; d.append(document.createElement("button")); document.body.append(d); d.showModal(); });
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(() => { const d = document.getElementById("over-filters"), open = d.open; d.remove(); return open; }), false, "the dialog closes");
    assert.equal(await pop.count(), 1, "the filters stay");
    await pop.getByRole("checkbox", {name: "Released"}).focus();
    await page.keyboard.press("Escape");
    await pop.waitFor({state: "detached"});
    assert.equal(await onFilters(), true, "Escape gives the focus back to Filters");
    console.log("PASS Parameter filters: a value filters, Clear clears, × and Escape close to Filters");

    // The Component library (Place › Component library…): the New menu holds the four creation commands; a press on a
    // row selects it, Enter on it places it; Tab goes row → Place → the detail; Cancel and a press outside place nothing.
    const catalogue = async () => {
      await page.evaluate(async () => { const h = WaffleNavHost; await h.selectDocument(h.documentRefs().find(d => d.kind === "schematic").id); h.act("library-catalogue"); });
      const d = dialog("Component library");
      await d.locator(".library-row").first().waitFor();
      return d;
    };
    const tool = () => page.evaluate(() => WaffleNavHost.tool());
    target = await catalogue();
    assert.deepEqual(await footer(target), ["Cancel", "Place*"]);
    assert.equal(await focused(), "Search component library");
    await button(target, "New").click();
    await page.getByRole("menuitem").first().waitFor();
    assert.deepEqual(await page.getByRole("menuitem").allTextContents(), ["New component…", "Manage families…", "Symbol wizard…", "IPC footprint wizard…"]);
    await page.keyboard.press("Escape");
    const capacitor = target.locator(".library-row").filter({hasText: "Capacitor"}).first();
    await capacitor.click();
    assert.equal(await tool(), "select", "a press only selects");
    assert.equal(await target.locator(".cat-pv-title strong").textContent(), "Capacitor");
    await page.keyboard.press("Tab");
    assert.equal(await focused(), "Place");
    await page.keyboard.press("Tab");
    assert.match(await focused(), /^Pins/, "Tab goes on from Place into the detail");
    await page.keyboard.press("Shift+Tab");
    assert.equal(await focused(), "Place");
    await button(target, "Cancel").click();
    await closed(target);
    assert.equal(await tool(), "select", "Cancel places nothing");
    target = await catalogue();
    await target.getByRole("searchbox").fill("capacitor");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await closed(target);
    assert.equal(await tool(), "place", "Enter on a row places it");
    await page.keyboard.press("Escape");
    target = await catalogue();
    await page.mouse.click(4, 450);
    await closed(target);
    assert.equal(await tool(), "select", "a press outside places nothing");
    console.log("PASS Component library: New menu, a press selects, Enter places, Tab order, Cancel and outside place nothing");

    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
};

if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  (async () => {
    const browser = await chromium.launch({headless: true, channel: "chrome"});
    try { await module.exports(browser); } finally { await browser.close(); }
  })().catch(error => { console.error(error); process.exit(1); });
}
