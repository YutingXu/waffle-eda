"use strict";
// The Library's editors and generators through their real dialogs (lib-editors): each main action does its own job,
// an editor shows its unsaved mark in all four forms (footprint and symbol editor, as a dialog and as a document tab),
// and every way of leaving an editor with unsaved changes asks the app's save question once, while a clean editor
// leaves without asking: the dialog's Cancel and Escape, the tab's × and Escape, Re-open in IPC wizard… and a project
// switch with an editor tab open. Node: node tests/library/browser-library-editors.js

const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

module.exports = async function libraryEditors(browser) {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}}), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  const question = page.locator("dialog.doc-tabs-dialog[open]");
  const asked = () => question.count();
  const answer = async label => { await question.getByRole("button", {name: label, exact: true}).click(); await question.waitFor({state: "detached"}); };
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText: "Sensor board"}).waitFor();
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleLibrary", "WaffleUIKit", "WaffleDocViews", "WaffleDocTabs", "WaffleSymbolWizardUI", "WaffleLibraryEditor"]);
      window.commits = [];
      window.record = (def, place, edit) => { commits.push({name: def.name, place: !!place, edit: !!edit}); };
    });
    const commits = () => page.evaluate(() => commits.splice(0));

    // b3-16: Add to library and Add and place each commit once, with their own place flag.
    for (const [label, place] of [["Add to library", false], ["Add and place", true]]) {
      await page.evaluate(() => WaffleFootprintWizardUI.open({commit: record}));
      const wizard = page.getByRole("dialog", {name: "IPC-7351B footprint wizard"});
      await wizard.getByRole("button", {name: label, exact: true}).click();
      await wizard.waitFor({state: "detached"});
      assert.deepEqual((await commits()).map(c => c.place), [place], `${label} commits with place ${place}`);
    }

    // b3-21: Add to library and Add and place each commit once, with their own place flag; focus starts on the name.
    for (const [label, place] of [["Add to library", false], ["Add and place", true]]) {
      await page.evaluate(() => WaffleLibraryEditor.open({library: WaffleNavHost.project().library, target: "schematic",
        commit: (def, andPlace) => { commits.push({name: def.name, place: !!andPlace}); }}));
      const form = page.getByRole("dialog", {name: "New component"});
      await form.waitFor();
      assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-label")), "Component name", "focus starts on Component name");
      await page.keyboard.type("Sensor link");
      await form.getByRole("button", {name: label, exact: true}).click();
      await form.waitFor({state: "detached"});
      assert.deepEqual(await commits(), [{name: "Sensor link", place}], `${label} adds the named component`);
    }

    // b3-34: Smart typing decides what GND becomes (power with it, its typed type without it).
    const gndType = () => page.evaluate(() => wizard.result().pins.find(p => p.base === "GND")?.electrical);
    await page.evaluate(() => { window.wizard = WaffleSymbolWizardUI.open({library: [], text: "1 GND input\n2 OUT output"}); });
    const symbolWizard = page.getByRole("dialog", {name: "Symbol wizard"});
    const smart = await gndType();
    await symbolWizard.getByRole("checkbox", {name: "Smart typing", exact: true}).uncheck();
    assert.notEqual(await gndType(), smart, "Smart typing off keeps GND's typed type");
    await symbolWizard.getByRole("button", {name: "Cancel", exact: true}).click();

    // b3-13: Hide markers hides the check markers on the canvas and says Show markers; it shows them again.
    await page.evaluate(() => { window.fe = WaffleFootprintEditor.open({library: [], commit: record}); });
    const editor = page.locator("dialog.fe-dialog[open]");
    const ink = () => page.evaluate(() => { const c = fe.dialog.querySelector(".fe-canvas"), d = c.getContext("2d").getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 0; i < d.length; i += 4) n += d[i] * 3 + d[i + 1] * 5 + d[i + 2] * 7; return n; });
    await page.evaluate(() => fe.change(() => { fe.draft.footprint.pads.push({number: "1", x: 0, y: 0, w: 1, h: 1, shape: "rect"}, {number: "1", x: 3, y: 0, w: 1, h: 1, shape: "rect"}); }));
    const shown = await ink();
    await editor.getByRole("button", {name: "Hide markers", exact: true}).click();
    const hidden = await ink();
    assert.notEqual(hidden, shown, "Hide markers repaints the canvas without them");
    await editor.getByRole("button", {name: "Show markers", exact: true}).click();
    assert.notEqual(await ink(), hidden, "Show markers brings them back");
    await editor.getByRole("button", {name: "Hide markers", exact: true}).waitFor();
    await page.evaluate(() => fe.dialog.close());

    // Unsaved changes are marked on the editor's tab, and Save keeps its name, in all four forms.
    const forms = [["Footprint editor", false], ["Footprint editor", true], ["Symbol editor", false], ["Symbol editor", true]];
    const open = (editorName, asTab) => page.evaluate(({editorName, asTab}) => {
      const E = editorName === "Footprint editor" ? WaffleFootprintEditor : WaffleSymbolEditor;
      window.ed = E.open({asTab, library: WaffleNavHost.project().library, commit: record, reopenWizard: d => commits.push({reopened: d.name})});
      return true;
    }, {editorName, asTab});
    const touch = () => page.evaluate(() => ed.change(() => { (ed.meta || ed.draft).value = "Changed " + Math.random(); }));
    const mark = () => page.evaluate(() => {
      const save = [...ed.dialog.querySelectorAll("button")].filter(b => b.textContent === "Save").length, tab = document.querySelector("#document-tabs .view-tab.is-shown");
      return [save, !!tab?.querySelector(".view-tab-close > .ui-dot").getClientRects().length, /^Unsaved changes\./.test(tab?.getAttribute("aria-description"))];
    });
    const isOpen = () => page.evaluate(() => ed.dialog.isConnected && ed.dialog.open);
    for (const [editorName, asTab] of forms) {
      await open(editorName, asTab);
      assert.deepEqual(await mark(), [1, false, false], `${editorName}${asTab ? " tab" : ""}: clean shows no mark`);
      if (asTab && editorName === "Symbol editor") {
        const field = page.locator(".se-dialog").getByRole("textbox", {name: "Name", exact: true});
        await field.fill("Renamed symbol");
        await field.blur();
        assert.deepEqual(await page.evaluate(async () => (await WaffleLazy.need("WaffleUpdate")).lockForRestart()),
          {unsaved: "“Renamed symbol”"}, "Install update names the edited symbol");
      } else await touch();
      assert.deepEqual(await mark(), [1, asTab, asTab], `${editorName}${asTab ? " tab" : ""}: unsaved changes show the mark`);
      await page.evaluate(() => ed.dialog.close());
    }

    // A symbol without pins says so where its pins are listed, and the first pin comes into view, with the keyboard kept.
    await open("Symbol editor", true);
    const symbol = page.locator(".se-dialog");
    await symbol.getByRole("tab", {name: "Pins", exact: true}).click();
    assert.equal(await symbol.locator(".ed-pin-table table").count(), 0, "no table heads over an empty list");
    await symbol.getByRole("list", {name: "Symbol checks"}).getByText("This symbol has no pins.").waitFor();
    await page.evaluate(() => { ed.stage.zoom(40, [10, 10]); }); // the pin's place is well out of view
    await symbol.locator(".ui-empty").getByRole("button", {name: "Add pin", exact: true}).click();
    assert.deepEqual(await page.evaluate(() => { const p = ed.model.pins[0], [x, y] = ed.stage.toScreen([p.x, p.y]), r = ed.dialog.querySelector(".fe-canvas").getBoundingClientRect();
      return [x > 0 && y > 0 && x < r.width && y < r.height, ed.dialog.contains(document.activeElement) && document.activeElement !== ed.dialog]; }), [true, true], "the first pin is in view and focus stays in the editor");
    await page.evaluate(() => ed.dialog.close());

    // A drag in the hand: Escape, Undo and Delete put it back and do nothing else, and the release lands nothing.
    for (const [editorName, asTab] of forms) {
      await open(editorName, asTab);
      const foot = editorName === "Footprint editor";
      const objects = () => page.evaluate(foot => JSON.stringify((foot ? ed.draft.footprint.pads : ed.model.pins).map(p => [p.number, p.x, p.y])), foot);
      await page.evaluate(foot => { ed.change(() => { if (foot) ed.draft.footprint.pads.push({number: "1", x: 0, y: 0, w: 2, h: 2, shape: "rect"}); else ed.model.pins.push({number: "1", name: "A", x: 0, y: 0, angle: 0, length: 2.54}); }); ed.setTool("select"); }, foot);
      const origin = () => page.evaluate(() => { const b = ed.dialog.querySelector(".fe-canvas").getBoundingClientRect(), p = ed.stage.toScreen([0, 0]); return [b.left + p[0], b.top + p[1]]; });
      await page.mouse.move(...await origin()); // the coordinates it shows may wrap the status line and resize the canvas
      await page.waitForTimeout(200);
      let from;
      const drag = async () => { from = await origin(); await page.mouse.move(...from); await page.mouse.down(); await page.mouse.move(from[0] + 160, from[1] + 100, {steps: 5}); };
      const before = await objects();
      for (const key of ["Escape", "ControlOrMeta+z", "Delete"]) {
        const what = `${editorName}${asTab ? " tab" : ""}, ${key} during a drag`;
        await drag();
        assert.notEqual(await objects(), before, `${what}: control, the object moves`);
        await page.keyboard.press(key);
        assert.equal(await objects(), before, `${what}: it is back in its place`);
        await page.mouse.move(from[0] + 20, from[1] + 180, {steps: 3});
        await page.mouse.up();
        assert.equal(await objects(), before, `${what}: the release lands nothing`);
        assert.equal(await isOpen(), true, `${what}: the editor stays`);
        await page.keyboard.press("Delete");
        assert.equal(await objects(), "[]", `${what}: the object is still selected`);
        await page.keyboard.press("ControlOrMeta+z");
        assert.equal(await objects(), before);
      }
      await drag(); await page.mouse.up();
      assert.notEqual(await objects(), before, "control: a drag that is not cancelled lands");
      await page.keyboard.press("ControlOrMeta+z");
      assert.equal(await objects(), before, "and is one step to undo");
      await page.evaluate(() => { ed.dialog.close(); });
      await page.waitForTimeout(80);
      if (await asked()) await answer("Don’t save");
    }

    // Every way out: clean leaves at once; dirty asks once, Cancel keeps the editor, Don't save leaves.
    const ways = {
      "Cancel": async () => page.locator("dialog[open].shell-dialog:is(.fe-dialog,.se-dialog)").getByRole("button", {name: "Cancel", exact: true}).click(),
      "Escape": async () => { await page.evaluate(() => ed.dialog.querySelector("canvas").focus()); await page.keyboard.press("Escape"); },
      "tab ×": async () => page.evaluate(() => document.querySelector(".document-tab[data-view^=\"" + (window.ed.dialog.classList.contains("fe-dialog") ? "footprint" : "symbol") + "-editor\"] .view-tab-close").click()),
      "project switch": async () => page.evaluate(() => { window.tx = WaffleLeaveProject.begin(WaffleNavHost, {settled: true}); window.leaving = tx.ask(); })
    };
    const plans = [
      ["Footprint editor", false, ["Cancel", "Escape"]], // a dialog editor is modal: no project switch asks it, as on main
      ["Symbol editor", false, ["Cancel", "Escape"]],
      ["Footprint editor", true, ["tab ×", "Escape", "project switch"]],
      ["Symbol editor", true, ["tab ×", "Escape", "project switch"]]
    ];
    for (const [editorName, asTab, how] of plans) for (const way of how) {
      const what = `${editorName}${asTab ? " tab" : ""}, ${way}`;
      // Clean: no question; the editor goes (a project switch lets it go).
      await open(editorName, asTab);
      await ways[way]();
      await page.waitForTimeout(80);
      assert.equal(await asked(), 0, `${what}: a clean editor does not ask`);
      if (way === "project switch") { assert.equal(await page.evaluate(() => leaving), true, `${what}: a clean editor lets the switch go`); await page.evaluate(() => { tx.cancel(); ed.dialog.close(); }); }
      else assert.equal(await isOpen(), false, `${what}: a clean editor closes`);
      // Dirty: one question; Cancel keeps the editor and its change.
      await open(editorName, asTab); await touch();
      await ways[way]();
      await question.waitFor();
      assert.equal(await asked(), 1, `${what}: one question`);
      assert.match(await question.locator("h2").textContent(), /^Save changes to “.+” before closing\?$/);
      await answer("Cancel");
      if (way === "project switch") assert.equal(await page.evaluate(() => { tx.cancel(); return leaving; }), false, `${what}: Cancel keeps the project`);
      assert.equal(await page.evaluate(() => ed.dialog.open && ed.dialog.unsaved()), true, `${what}: Cancel keeps the editor and its change`);
      // Dirty again: Don't save lets it go, without a second question.
      await ways[way]();
      await question.waitFor();
      await answer("Don’t save");
      await page.waitForTimeout(80);
      assert.equal(await asked(), 0, `${what}: no second question`);
      if (way === "project switch") { assert.equal(await page.evaluate(() => leaving), true, `${what}: Don't save lets the switch go`); await page.evaluate(() => { tx.cancel(); ed.dialog.close(); }); }
      else assert.equal(await isOpen(), false, `${what}: Don't save closes the editor`);
      assert.deepEqual(await commits(), [], `${what}: nothing was saved`);
    }

    // Re-open in IPC wizard… on a wizard footprint: clean goes at once; dirty asks first, and Save saves before it goes.
    const wizardDef = await page.evaluate(() => { const d = WaffleFootprintWizard.generate(WaffleFootprintWizard.defaults("gullwing", "SOIC-8")); d.id = Waffle.id(); return d; });
    for (const dirty of [false, true]) {
      await page.evaluate(def => { window.ed = WaffleFootprintEditor.open({def, library: [], commit: record, reopenWizard: d => commits.push({reopened: d.name})}); }, wizardDef);
      if (dirty) await touch();
      await page.locator("dialog.fe-dialog[open]").getByRole("button", {name: "Re-open in IPC wizard…", exact: true}).click();
      if (dirty) { await question.waitFor(); assert.equal(await asked(), 1); await answer("Save"); }
      await page.waitForFunction(() => !ed.dialog.open);
      const done = await commits();
      assert.deepEqual(done.map(c => c.reopened ? "reopened" : "saved"), dirty ? ["saved", "reopened"] : ["reopened"], `Re-open in IPC wizard… ${dirty ? "after Save" : "clean"}`);
      await page.evaluate(() => document.querySelector("dialog.fw-dialog[open]")?.close());
    }
    // A clean handoff uses the latest symbol metadata. Batch creates independent
    // components in one Undo step and leaves the original wizard usable.
    await page.evaluate(def => {
      const h = WaffleNavHost, ctx = {currentProject: h.project, edit: h.edit, info: h.info};
      WaffleLibraryPanelUI.commitDef(ctx, def);
      window.ed = WaffleLibraryPanelUI.openFootprintEditor(ctx, def);
      WaffleLibraryPanelUI.commitDef(ctx, {...def, description: "Edited on the symbol tab"});
    }, wizardDef);
    const reopen = () => page.locator("dialog.fe-dialog[open]").getByRole("button", {name: "Re-open in IPC wizard…", exact: true}).click();
    await reopen();
    const ipc = page.getByRole("dialog", {name: "IPC-7351B footprint wizard"});
    await ipc.getByRole("button", {name: "Batch…"}).click();
    const batch = page.getByRole("dialog", {name: "Batch footprints"});
    await batch.getByRole("textbox", {name: "Footprint specs (CSV)"}).fill("family,preset,id\nchip,0805," + wizardDef.id + "\ngullwing,SOIC-8," + wizardDef.id);
    await batch.getByRole("button", {name: "Generate", exact: true}).click();
    const libraryState = () => page.evaluate(id => {
      const h = WaffleNavHost, lib = h.project().library;
      return {count: lib.length, ids: new Set(lib.map(d => d.id)).size, steps: h.undoSteps().history.length,
        description: lib.find(d => d.id === id).description};
    }, wizardDef.id);
    const before = await libraryState();
    await batch.getByRole("button", {name: "Add all to library"}).click();
    await batch.waitFor({state: "detached"});
    assert.deepEqual(await libraryState(), {...before, count: before.count + 2, ids: before.ids + 2, steps: before.steps + 1});
    await ipc.getByRole("button", {name: "Add to library", exact: true}).click();
    await ipc.waitFor({state: "detached"});
    const after = await libraryState();
    assert.equal(after.description, "Edited on the symbol tab");
    for (let i = before.steps; i < after.steps; i++) await page.evaluate(() => WaffleNavHost.act("undo"));
    assert.deepEqual(await libraryState(), before);
    for (let i = before.steps; i < after.steps; i++) await page.evaluate(() => WaffleNavHost.act("redo"));
    assert.deepEqual(await libraryState(), after);

    // A conflict on Save during the handoff must leave the local draft open.
    await page.evaluate(id => {
      const h = WaffleNavHost, ctx = {currentProject: h.project, edit: h.edit, info: h.info};
      const def = h.project().library.find(d => d.id === id);
      window.ed = WaffleLibraryPanelUI.openFootprintEditor(ctx, def);
      ed.change(() => { ed.draft.description = "Local edit"; });
      WaffleLibraryPanelUI.commitDef(ctx, {...def, description: "Other edit"});
    }, wizardDef.id);
    await reopen();
    await answer("Save");
    assert.equal(await ipc.count(), 0);
    assert.equal(await page.evaluate(() => ed.dialog.open && ed.dialog.unsaved() && ed.draft.description), "Local edit");
    assert.equal((await libraryState()).description, "Other edit");
    await page.evaluate(() => ed.dialog.close());

    // A pad stack in Full has a row for each inner layer of the project's board, and its removed middle land stays removed.
    await page.evaluate(() => {
      const project = Waffle.clone(WaffleNavHost.project()), land = size => ({w: size, h: size, shape: "round"});
      project.documents.find(d => d.kind === "pcb").stackup = {version: 1, layers: WaffleStackup.preset("6").layers};
      window.fe = WaffleLibraryPanelUI.openFootprintEditor({project, info() {}}, null);
      fe.change(() => { fe.draft.footprint.pads.push({number: "1", x: 0, y: 0, ...land(1.8), drill: .8, layer: "Multi", plated: true,
        stackMode: "tmb", padStack: {Top: land(1.8), Mid: land(0), Bottom: land(1.8)}}); });
      fe.select([0], []);
    });
    await editor.getByRole("combobox", {name: "Pad stack", exact: true}).selectOption("full");
    assert.deepEqual(await page.evaluate(() => Object.entries(fe.draft.footprint.pads[0].padStack).map(([layer, row]) => [layer, row.w])),
      [["Top", 1.8], ["Inner 1", 0], ["Inner 2", 0], ["Inner 3", 0], ["Inner 4", 0], ["Bottom", 1.8]]);
    await page.evaluate(() => fe.dialog.close());

    // Save Footprint first. Resolving a conflict must keep both tabs' independent changes.
    await page.evaluate(() => {
      const h = WaffleNavHost, ctx = {currentProject: h.project, edit: h.edit, info: h.info};
      const def = Waffle.clone(h.project().library.find(d => d.symbol && d.footprint));
      window.step = "ISO-10303-21;\nHEADER;ENDSEC;DATA;ENDSEC;END-ISO-10303-21;\n";
      def.footprint.model3d = {file: "r.step", stepText: step};
      WaffleLibraryPanelUI.commitDef(ctx, def);
      window.savedPart = () => h.project().library.find(d => d.id === def.id);
      window.ed = WaffleLibraryPanelUI.openSymbolEditor(ctx, def, {asTab: true});
      window.fe = WaffleLibraryPanelUI.openFootprintEditor(ctx, def, {asTab: true});
      ed.change(() => { ed.meta.value = "First draft"; ed.meta.description = "Symbol edit"; });
      fe.change(() => { fe.draft.value = "Saved value"; fe.draft.footprint.name = "Footprint edit"; });
    });
    assert.equal(await page.evaluate(() => fe.draft.footprint.model3d.stepText === step && WaffleLibraryStore.hoisted(savedPart())), true);
    const save = selector => page.locator(selector).getByRole("button", {name: "Save", exact: true}).click();
    await save(".fe-dialog");
    await page.locator('.document-tab[data-view^="symbol-editor:"]').click();
    await save(".se-dialog");
    assert.equal(await page.evaluate(() => ed.dialog.open && ed.dialog.unsaved() && ed.meta.value === "First draft" &&
      savedPart().value === "Saved value"), true, "a conflicting save keeps both values");
    assert.match(await page.locator(".se-dialog .fe-hint.bad").textContent(), /value.*changed elsewhere/);
    await page.evaluate(() => ed.change(() => { ed.meta.value = savedPart().value; }));
    await save(".se-dialog");
    assert.deepEqual(await page.evaluate(() => [ed.dialog.open, savedPart().value, savedPart().description, savedPart().footprint.name]),
      [false, "Saved value", "Symbol edit", "Footprint edit"]);
    assert.equal(await page.evaluate(() => WaffleLibraryStore.stepTextOf(WaffleNavHost.project(), savedPart().footprint.model3d) === step), true);

    // Delay lazy tools and numeric validation while activating a second copy with identical IDs.
    const outcomes = await page.evaluate(async () => {
      const H = WaffleNavHost, lazy = WaffleLazy, fields = await lazy.need("WaffleNumericFields"), spice = globalThis.WaffleSpiceImportUI;
      await lazy.need("WafflePartInspector");
      const p = H.project(), owner = H.activeProjectId(), sheet = p.documents.find(d => d.kind === "schematic");
      await H.openProject(Waffle.clone(p), {forceNewSlot: true, dirty: false});
      const other = H.activeProjectId(), results = [];
      if (owner === other) throw Error("Expected two sessions");
      const click = (node, text) => [...node.querySelectorAll("button")].find(b => b.textContent === text).click();
      try {
        for (const switched of [false, true]) {
          await H.activateProject(owner);
          await H.selectDocument(sheet.id);
          let resume, edited = 0, opened = 0;
          const delay = () => new Promise(resolve => { resume = resolve; });
          const ctx = {currentProject: H.project, edit: fn => { edited++; fn(); }};
          const {dialog} = WaffleLibraryPanelUI.panelApi().openWizard(ctx);
          globalThis.WaffleNumericFields = {...fields, pending: () => true, flush: delay};
          click(dialog, "Add to library");
          globalThis.WaffleNumericFields = fields;
          if (switched) await H.activateProject(other);
          resume(true);
          await new Promise(requestAnimationFrame);
          dialog.close();
          await H.activateProject(owner);
          const section = document.body.appendChild(document.createElement("div"));
          const part = sheet.items.find(i => i.ref === "R1");
          WafflePartInspector.extend(section, part, H.defs().get(part.def), ctx);
          globalThis.WaffleSpiceImportUI = undefined;
          globalThis.WaffleLazy = {...lazy, need: name => name === "WaffleSpiceImportUI" ? delay() : lazy.need(name)};
          click(section, "Import SPICE model…");
          if (switched) await H.activateProject(other);
          globalThis.WaffleSpiceImportUI = {open() { opened++; }};
          resume();
          await new Promise(requestAnimationFrame);
          section.remove();
          const symbol = WaffleSymbolEditor.open({library: p.library});
          symbol.change(() => { symbol.simModels.spice = {kind: "subckt", name: "A", pinMap: {}}; });
          symbol.setTab("models");
          globalThis.WaffleSpiceImportUI = undefined;
          click(symbol.dialog, "Visual mapper…");
          if (switched) symbol.dialog.close();
          globalThis.WaffleSpiceImportUI = {open() { opened++; }};
          resume();
          await new Promise(requestAnimationFrame);
          symbol.dialog.close();
          results.push([edited, opened]);
        }
        return results;
      } finally {
        globalThis.WaffleNumericFields = fields;
        globalThis.WaffleLazy = lazy;
        globalThis.WaffleSpiceImportUI = spice;
      }
    });
    assert.deepEqual(outcomes, [[1, 2], [0, 0]]);

    // Saving a second project for Quit parks the first project's tabs. A Save question asked before that
    // closes, and the parked draft reaches neither copy.
    for (const kind of ["Symbol", "Footprint"]) {
      await page.evaluate(kind => {
        const h = WaffleNavHost, def = h.project().library.find(d => d.symbol && d.footprint);
        const tab = WaffleLibraryPanelUI["open" + kind + "Editor"]({currentProject:h.project, edit:h.edit, info:h.info}, def, {asTab:true});
        tab.change(() => { (tab.meta || tab.draft).value = "Parked " + kind; });
        window.pending = {owner:h.activeSession(), tab, def, closing:tab.dialog.requestClose()};
      }, kind);
      await question.waitFor();
      await page.evaluate(async () => {
        const h = WaffleNavHost;
        pending.resume = WaffleDocViews.parkForClose();
        if (!await h.activateProject(h.sessions().find(s => s !== pending.owner).id)) throw Error("Could not activate the copy");
      });
      await question.waitFor({state:"detached"});
      assert.deepEqual(await page.evaluate(async () => {
        const h = WaffleNavHost, {owner, tab, def, closing, resume} = pending;
        await closing;
        const untouched = h.project().library.find(d => d.id === def.id).value === def.value;
        await h.activateProject(owner.id);
        resume();
        const kept = tab.dialog.open && tab.dialog.isConnected && tab.dialog.unsaved();
        tab.dialog.close();
        return [untouched, kept];
      }), [true, true], kind + " draft survives a stale Save question");
    }
    // Board drafts share the project and component IDs. Hidden edits belong
    // to the working revision, even when Undo would restore the other one.
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleRevisionsUI");
      await WaffleRevisionsUI.newFrom({}, null);
      await WaffleRevisionsUI.newFrom({}, null);
      await WaffleRevisionsUI.switchDraft({}, "A");
      await WaffleRevisionsUI.switchDraft({}, "B");
    });
    for (const kind of ["Symbol", "Footprint"]) {
      assert.deepEqual(await page.evaluate(async kind => {
        const h = WaffleNavHost, R = WaffleRevisionsUI, V = WaffleDocViews;
        const def = h.project().library.find(d => d.symbol && d.footprint);
        const tab = WaffleLibraryPanelUI["open" + kind + "Editor"]({currentProject:h.project, edit:h.edit, info:h.info}, def, {asTab:true});
        tab.change(() => { (tab.meta || tab.draft).value = "Only B"; });
        V.showCanvas();
        h.act("undo");
        await new Promise(requestAnimationFrame);
        const afterUndo = h.project().revision.letter;
        const switched = await R.switchDraft({}, "A");
        const started = await R.newFrom({}, null);
        const kept = tab.dialog.open && tab.dialog.unsaved();
        tab.dialog.close();
        return [afterUndo, switched, started, kept, h.project().revision.letter];
      }, kind), ["B", null, null, true, "B"], kind + " keeps its dirty draft through attempted transitions");
      await page.waitForFunction(() => !document.querySelector(".doc-view > dialog:not([open])"));
    }
    assert.deepEqual(await page.evaluate(async () => {
      const h = WaffleNavHost, def = h.project().library.find(d => d.symbol && d.footprint);
      const tabs = ["Symbol", "Footprint"].map(kind => WaffleLibraryPanelUI["open" + kind + "Editor"](
        {currentProject:h.project, edit:h.edit, info:h.info}, def, {asTab:true}));
      WaffleDocViews.showCanvas();
      await WaffleRevisionsUI.switchDraft({}, "A");
      return [h.project().revision.letter, ...tabs.map(t => t.dialog.open)];
    }), ["A", false, false], "clean editors retire with their draft");

    // Simulate a draft adopted outside the revisions dialog. Even an editor
    // already holding a dirty copy cannot write it into the new draft.
    await page.evaluate(() => {
      const h = WaffleNavHost, p = h.project();
      window.ed = WaffleLibraryPanelUI.openSymbolEditor({currentProject:h.project, edit:h.edit, info:h.info}, savedPart(), {asTab:true});
      ed.change(() => { ed.meta.value = "Only A"; });
      h.edit(() => WaffleRevisions.switchTo(p, "B"), "Adopt B", h.touchedAll);
    });
    await save(".se-dialog");
    assert.match(await page.locator(".se-dialog .fe-hint.bad").textContent(), /original project and board revision/);
    assert.deepEqual(await page.evaluate(() => [WaffleNavHost.project().revision.letter, savedPart().value, ed.dialog.unsaved()]),
      ["B", "Saved value", true]);
    assert.deepEqual(errors, []);
    console.log("PASS library editors: commits, unsaved marks, close prompts and concurrent edits to one component");
  } finally { await page.close(); }
};

if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  (async () => {
    const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
    try { await module.exports(browser); } finally { await browser.close(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
