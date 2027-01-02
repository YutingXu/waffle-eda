"use strict";
// A project switch that edits nothing still tells the modules (#378): switching workspace tabs and opening a
// clean .waffle folder end with one "change" after their "replace", like every other switch, so what refreshes
// on "change" follows: the revision chip and the Datasheet panel show the project now in front, a Constraint
// Manager open on the project left behind closes (a cell being edited in it committed first), and the tabs know
// which documents an edit changed, also on a project just opened clean. The switch stays a switch: nothing turns
// unsaved, no Undo step, no autosave, and what works only after edits (onEdit) does not run: no repour,
// no cross-fade, no "last edit" for Jump to Alert, also from an edit of the project left in the switch's
// task. Opening a project still has its associative dimensions follow their objects; a refused edit is announced as
// shown. (The writer's windows: window-workspace.cjs.)
const assert = require("node:assert/strict"), path = require("node:path"), {pathToFileURL} = require("node:url");
const url = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;

module.exports = async function projectSwitch(browser) {
  await views(browser);
  await edits(browser);
  await draftsInPlace(browser);
};

// Opening another draft keeps the project object and every document object it shares (#622), so a guard that
// compares objects still passes. A dialog already open, a tool and a delayed command each started on one draft must
// leave the other alone: no change to its design, no Undo step, no authored edit (what marks it unsaved) and no
// success message. Without the switch each applies as exactly one Undo step. A tool for the board stays open while
// another document of the same draft is edited and closes when the other draft opens. The PDN analyser stores the
// setup it analysed, a guessed one included, and closing it untouched stores nothing.
async function draftsInPlace(browser) {
  const page = await browser.newPage({viewport: {width: 1400, height: 900}, reducedMotion: "reduce"});
  const errors = []; page.on("pageerror", e => errors.push(e.message)); page.setDefaultTimeout(30000);
  try {
    await page.goto(url);
    await page.getByRole("button", {name: "Continue to editor", exact: true}).click();
    const failures = await page.evaluate(async () => {
      const h = WaffleNavHost, lazy = WaffleLazy, failures = [];
      const frame = () => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const open = selector => document.querySelector(selector + "[open]");
      const click = (root, label) => [...root.querySelectorAll("button")].find(b => b.textContent.trim() === label).click();
      await lazy.need(["WaffleUIKit", "WaffleRevisions", "WaffleRevisionsUI", ...lazy.forAction("drawing-title-block", "drawing"),
        ...lazy.forAction("autoplace-proposal", "pcb"), ...lazy.forAction("pdn-analysis", "pcb"),
        ...lazy.forAction("panelize", "pcb"), ...lazy.forAction("swap-optimise", "pcb")]);
      const RV = WaffleRevisionStore, project = WaffleParts.example();
      project.name = "Drafts";
      const board = project.documents.find(d => d.kind === "pcb");
      // Unrouted, so that Auto place and Arrange move footprints.
      board.items = board.items.filter(i => i.kind !== "track" && i.kind !== "via");
      delete board.pdn;
      const drawing = WaffleDrawing.create(project, {name: "Assembly", board: board.id});
      project.documents.push(drawing);
      RV.start(project, {letter: "A"});
      await h.openProject(project, {dirty: false, forceNewSlot: true});
      const first = RV.working(h.project()).id;
      h.edit(() => RV.newFrom(h.project()), "New revision", h.touchedAll);
      const drafts = [first, RV.working(h.project()).id];
      // History › Open on the parked draft: an edit that keeps the project and its documents.
      let switched = null;
      const switchDraft = async () => {
        const kept = [h.project(), h.project().documents.find(d => d.id === board.id)];
        const parked = drafts.find(id => id !== RV.working(h.project()).id);
        if (!await WaffleRevisionsUI.switchDraft({}, parked)) throw Error("The draft did not open: " + h.lastInfo());
        if (h.project() !== kept[0] || h.project().documents.find(d => d.id === board.id) !== kept[1]) throw Error("Expected the switch to keep its objects");
        switched = state();
      };
      const isOpen = id => !!globalThis.WaffleToolSurface?.get(id)?.isOpen();
      const openTool = async action => {
        const id = {"pdn-analysis": "pdn", "swap-optimise": "pin-swap"}[action] || action;
        h.act(action);
        for (let n = 0; n < 100 && !isOpen(id); n++) await frame();
      };
      // Opens the PDN analyser and sets its maximum drop, as typed in the field.
      const openPDN = async drop => {
        await openTool("pdn-analysis");
        const field = document.querySelector('[data-tool-surface="pdn"] input[aria-label="Maximum drop (%)"]');
        field.value = String(drop);
        for (const type of ["input", "change"]) field.dispatchEvent(new Event(type, {bubbles: true}));
      };
      const state = () => ({design: JSON.stringify(h.project().documents), undo: h.undoSteps().history.length, authored: h.authoredRevision()});
      // The board has no PDN setup: the analyser shows a guessed one.
      await h.selectDocument(board.id);
      const untouched = state();
      await openTool("pdn-analysis");
      globalThis.WaffleToolSurface.get("pdn").close();
      if (JSON.stringify(state()) !== JSON.stringify(untouched)) failures.push("PDN analyser: closing it untouched stored its guess");
      await openTool("pdn-analysis");
      await WafflePDNView.analyse();
      const analysed = state(), nets = h.doc().pdn ? WafflePDN.read(h.doc()).nets.length : 0;
      globalThis.WaffleToolSurface.get("pdn").close();
      if (!nets || analysed.undo !== untouched.undo + 1) failures.push("PDN analyser: Analyse stores the guessed setup as one Undo step");
      if (JSON.stringify(state()) !== JSON.stringify(analysed)) failures.push("PDN analyser: closing after Analyse wrote again");
      // Each case starts the pending work, optionally switches drafts, then finishes it. `applied` says whether it landed.
      const cases = {
        async "title block editor"(switching) {
          await h.selectDocument(drawing.id);
          h.act("drawing-title-block");
          await frame();
          const d = open("dialog"), title = d.querySelector("input");
          title.value = "Draft title " + switching; title.dispatchEvent(new Event("input", {bubbles: true}));
          if (switching) await switchDraft();
          if (d.open) click(d, "Apply");
          d.open && d.close();
          return {applied: h.doc().drawing?.titleBlock?.fields?.title === "Draft title " + switching, success: /Title block updated/};
        },
        async "auto place proposal"(switching) {
          await h.selectDocument(board.id);
          h.act("autoplace-proposal");
          await frame();
          const d = open("dialog.autoplace-dialog");
          for (let n = 0; n < 100 && !/footprints move/.test(d.innerText); n++) await new Promise(r => setTimeout(r, 20));
          const before = JSON.stringify(board.items.filter(i => i.kind === "part").map(i => [i.x, i.y]));
          if (switching) await switchDraft();
          if (d.open) click(d, "Apply selected");
          d.open && d.close();
          const parts = h.project().documents.find(x => x.id === board.id).items.filter(i => i.kind === "part");
          return {applied: JSON.stringify(parts.map(i => [i.x, i.y])) !== before, success: /Auto place · /};
        },
        // The analyser writes a setting the user changed in it when it closes.
        async "PDN analyser"(switching) {
          await h.selectDocument(board.id);
          await openPDN(switching ? 7 : 8);
          if (switching) await switchDraft();
          globalThis.WaffleToolSurface?.get("pdn")?.close();
          return {applied: h.project().documents.find(x => x.id === board.id).pdn?.nets?.[0]?.maxDropPct === (switching ? 7 : 8), success: /PDN/};
        },
        async "delayed auto place"(switching) {
          await h.selectDocument(board.id);
          let resume;
          globalThis.WaffleLazy = {...lazy, need: (name, o) => name === "WaffleUIKit" ? new Promise(r => { resume = r; }) : lazy.need(name, o)};
          try { h.act("autoplace-proposal"); } finally { globalThis.WaffleLazy = lazy; }
          if (!resume) throw Error("Auto place did not reach its dialog load");
          if (switching) await switchDraft();
          resume(WaffleUIKit);
          await frame();
          const d = open("dialog.autoplace-dialog");
          d?.close();
          return {applied: !!d, steps: 0, success: /Auto place · /};
        },
        // A board command waits on two clicks; the editor's command context binds what it edits.
        async "arrange within rectangle"(switching) {
          await h.selectDocument(board.id);
          const parts = () => h.project().documents.find(x => x.id === board.id).items.filter(i => i.kind === "part");
          const ids = parts().map(i => i.id), at = () => JSON.stringify(parts().map(i => [i.x, i.y]));
          let before = at();
          h.select(ids, ids[0]);
          h.act("arrange-rect");
          for (let n = 0; n < 100 && !/first corner/.test(h.lastInfo()); n++) await frame();
          // (The other draft has its own placement: what counts is any move after it opens.)
          if (switching) { await switchDraft(); before = at(); }
          const canvas = h.canvas(), r = canvas.getBoundingClientRect();
          for (const [x, y] of switching ? [[.2, .2], [.8, .8]] : [[.1, .1], [.6, .6]]) {
            const at = {clientX: r.left + r.width * x, clientY: r.top + r.height * y, button: 0, buttons: 1, bubbles: true, pointerId: 1, isPrimary: true};
            canvas.dispatchEvent(new PointerEvent("pointerdown", at));
            canvas.dispatchEvent(new PointerEvent("pointerup", {...at, buttons: 0}));
            await frame();
          }
          h.act("escape");
          return {applied: at() !== before, success: /Arranged/};
        }
      };
      for (const [name, run] of Object.entries(cases)) {
        for (const switching of [true, false]) {
          const said = h.lastInfo(), before = state();
          switched = null;
          const result = await run(switching);
          const after = state();
          if (!switching && (!result.applied || after.undo !== before.undo + (result.steps ?? 1))) failures.push(name + ": a valid application is one Undo step");
          if (switching && (result.applied || JSON.stringify(after) !== JSON.stringify(switched))) failures.push(name + ": changed the draft opened in its place");
          if (switching && h.lastInfo() !== said && result.success.test(h.lastInfo())) failures.push(name + ": reported success after the switch");
        }
      }
      // A setting the analyser saved and the user then undid stays undone when the analyser closes.
      await h.selectDocument(board.id);
      await openPDN(9);
      await WafflePDNView.analyse();
      if (h.doc().pdn?.nets?.[0]?.maxDropPct !== 9) failures.push("PDN analyser: Analyse saves its setup");
      h.act("undo");
      const undone = state();
      globalThis.WaffleToolSurface?.get("pdn")?.close();
      if (JSON.stringify(state()) !== JSON.stringify(undone)) failures.push("PDN analyser: closing re-applied an undone setup");
      // Panelize (opened from the board, it shows the panel) and the pin optimiser stay open while the board and
      // another document are edited in their own tabs, and close when the other draft opens.
      await h.selectDocument(board.id);
      await openTool("swap-optimise");
      await openTool("panelize");
      await h.selectDocument(board.id);
      h.edit(() => { h.doc().items.find(i => i.kind === "part").x += 1; }, "Move on the board");
      await h.selectDocument(drawing.id);
      h.edit(() => { h.doc().name += " (edited)"; }, "Rename the drawing");
      await frame();
      for (const id of ["panelize", "pin-swap"]) if (!isOpen(id)) failures.push(id + ": closed on an edit of another document");
      await switchDraft();
      await frame();
      for (const id of ["panelize", "pin-swap"]) if (isOpen(id)) failures.push(id + ": stayed open on the other draft");
      return failures;
    });
    assert.deepEqual(failures, [], "work started on one draft leaves the draft opened in its place alone");
    assert.deepEqual(errors, []);
    console.log("PASS drafts switched in place: an open dialog, a tool and a delayed command leave the other draft alone; each applies as one Undo step otherwise; board tools stay open across edits of other documents; PDN Analyse stores its guess, closing untouched stores nothing");
  } finally { await page.close(); }
}

async function views(browser) {
  const page = await browser.newPage({viewport: {width: 1400, height: 900}, reducedMotion: "reduce"});
  const errors = []; page.on("pageerror", e => errors.push(e.message)); page.setDefaultTimeout(15000);
  try {
    await page.goto(url);
    await page.getByRole("button", {name: "Continue to editor", exact: true}).click();
    await page.evaluate(async () => {
      const H = WaffleNavHost;
      WafflePrefs.set("butter.datasheets", true);
      await WaffleLazy.need(["WaffleRevisions", "WaffleRevisionsUI", "WaffleDatasheetReader", "WaffleConstraints", "WaffleBrowserProject", "WaffleDocTabs"]);
      const project = (name, revision, datasheets) => {
        const p = WaffleParts.example(); p.name = name; p.datasheets = datasheets;
        if (revision) p.revision = {letter: revision, status: "draft"}; else delete p.revision;
        for (const d of p.documents) if (d.kind === "pcb") d.name = name + " board";
        return p;
      };
      await H.replaceProject(project("Alpha", "C", [{id: "ds-alpha", title: "Alpha datasheet", pageCount: 2}]), {copy: true, dirty: false, force: true});
      await H.openProject(project("Beta", null, []), {copy: true, dirty: false, forceNewSlot: true});
      globalThis.__folder = () => {
        const stored = WaffleFormat2Model.fromEditor(project("Folder", "D", []), {});
        const files = new Map(stored.files.map(r => [r.path, WaffleFormat2.serialize(r.file)]));
        for (const r of [...stored.models, ...stored.assets]) files.set(r.path, r.bytes);
        return H.openFiles([{name: stored.manifestPath, folderProject: WaffleBrowserProject.create(stored.manifestPath, files)}]);
      };
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      // Asked autosaves (editor.js scheduleAutosave), from here on.
      const schedule = WaffleAutosave.schedule;
      globalThis.__autosaves = 0; WaffleAutosave.schedule = (...a) => { __autosaves++; return schedule.apply(WaffleAutosave, a); };
      globalThis.__events = []; globalThis.__dirtied = 0;
      for (const t of ["replace", "change"]) H.on(t, () => __events.push(t));
      H.on("dirty", d => { if (d) __dirtied++; });
      await WaffleDatasheetReader.toggle();
    });
    // What the switch shows and what it leaves as it was, read once the debounced views have painted.
    const shown = async (step, name) => {
      assert.equal(await page.evaluate(() => WaffleNavHost.project().name), name, step);
      await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
      return page.evaluate(() => {
        const H = WaffleNavHost, chip = document.querySelector(".revision-chip"), list = document.querySelector(".panel-datasheet");
        const out = {events: __events.splice(0), chip: chip && !chip.hidden ? chip.textContent : null,
          datasheets: [...list.querySelectorAll("[data-id]")].map(r => r.dataset.id),
          dirty: H.isDirty(), dirtied: __dirtied, undo: H.undoSteps().history.length, folder: H.folderProject()?.dirty ?? null};
        __dirtied = 0;
        return out;
      });
    };
    const id = name => page.evaluate(n => WaffleNavHost.projects().find(p => p.name === n).id, name);
    const alpha = await id("Alpha"), beta = await id("Beta");
    const clean = {dirty: false, dirtied: 0, undo: 0, folder: null};
    // The tabs know Beta's saved moment: an edit of its sheet leaves its board unchanged.
    const editedTabs = async step => {
      await page.waitForTimeout(700);
      const modified = await page.evaluate(() => {
        const H = WaffleNavHost, sheet = H.project().documents.find(d => d.kind === "schematic"), board = H.project().documents.find(d => d.kind === "pcb");
        H.edit(() => { sheet.name += " (edited)"; }, "Rename sheet", [{doc: sheet, items: [], fields: ["name"]}]);
        return {sheet: WaffleDocTabs.modified(sheet.id), board: WaffleDocTabs.modified(board.id)};
      });
      assert.deepEqual(modified, {sheet: true, board: false}, step + " only the edited document counts as changed");
      await page.evaluate(async () => {
        WaffleNavHost.act("undo"); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        __events.length = 0; __dirtied = 0; __autosaves = 0;
      });
    };
    await editedTabs("on a project opened clean");

    // A Constraint Manager open on Beta closes when Alpha comes to the front, its cell being edited committed
    // to Beta first, as its blur would: the switch's own "change" follows that edit's.
    await page.evaluate(() => WaffleNavHost.act("constraints"));
    const manager = page.locator(".cm-tool:has(.cm-search)"), cell = manager.locator("td.editable").first();
    await manager.waitFor();
    const column = await cell.getAttribute("data-c"), row = await cell.evaluate(td => td.parentElement.dataset.key);
    // A key that comes right after the second click opens the field, and the double-click does not start it again.
    assert.equal(await cell.evaluate(async td => {
      const grid = td.closest(".ui-sheet-wrap");
      td.dispatchEvent(new MouseEvent("click", {bubbles: true, detail: 2}));
      grid.dispatchEvent(new KeyboardEvent("keydown", {key: "7", bubbles: true}));
      await new Promise(r => setTimeout(r, 50));
      return grid.querySelector("[data-grid-editing]")?.value;
    }), "7", "the typed value stays in its field");
    await page.keyboard.press("Escape");
    await cell.dblclick();
    await page.keyboard.type("0.33");
    assert.equal(await manager.locator("[data-grid-editing]").inputValue(), "0.33", "a cell is being edited");
    await page.evaluate(id => WaffleNavHost.activateProject(id), alpha);
    assert.deepEqual(await shown("tab to Alpha", "Alpha"), {...clean, events: ["change", "replace", "change"], chip: "Rev C · Draft", datasheets: ["ds-alpha"]},
      "a workspace tab switch is announced once and the views show Alpha");
    await manager.waitFor({state: "detached"}).catch(() => assert.fail("the Constraint Manager of Beta closes"));
    await page.evaluate(id => WaffleNavHost.activateProject(id), beta);
    // Beta holds the committed cell; the switch neither marks nor clears its unsaved state.
    assert.deepEqual(await shown("tab to Beta", "Beta"), {...clean, dirty: true, undo: 1, events: ["replace", "change"], chip: null, datasheets: []},
      "the views follow back to Beta");
    await page.evaluate(() => WaffleNavHost.act("constraints"));
    await manager.waitFor();
    assert.match(await manager.locator(`tr[data-key="${row}"] td[data-c="${column}"]`).innerText(), /^0\.33\b/, "the cell edited before the switch is Beta's");
    // It closes when an edit deletes its board, also with another document in front (its "change" listener).
    assert.equal(await page.evaluate(async () => {
      const H = WaffleNavHost, p = H.project(), board = H.doc();
      await H.selectDocument(p.documents.find(d => d.kind === "schematic").id);
      const open = !!document.querySelector(".cm-tool:has(.cm-search)");
      H.edit(() => { p.documents.splice(p.documents.indexOf(board), 1); }, "Delete board");
      return open;
    }), true, "the Constraint Manager stays open with the sheet in front");
    await manager.waitFor({state: "detached"}).catch(() => assert.fail("the Constraint Manager closes when an edit deletes its board"));
    await page.evaluate(() => { WaffleNavHost.act("undo"); WaffleNavHost.act("undo"); __events.length = 0; __dirtied = 0; });
    assert.equal(await page.evaluate(() => __autosaves), 0, "a tab switch asks no autosave");
    await editedTabs("after a tab switch");

    assert.equal(await page.evaluate(() => __folder()), true, "the folder opens");
    assert.deepEqual(await shown("folder open", "Folder"), {...clean, folder: false, events: ["replace", "change"], chip: "Rev D · Draft", datasheets: []},
      "a clean folder open is announced once and leaves the folder saved");
    const folder = await id("Folder");
    await page.evaluate(id => WaffleNavHost.activateProject(id), alpha);
    assert.deepEqual(await shown("folder tab to Alpha", "Alpha"), {...clean, events: ["replace", "change"], chip: "Rev C · Draft", datasheets: ["ds-alpha"]});
    await page.evaluate(id => WaffleNavHost.activateProject(id), folder);
    assert.deepEqual(await shown("tab to the folder", "Folder"), {...clean, folder: false, events: ["replace", "change"], chip: "Rev D · Draft", datasheets: []},
      "a folder's tab comes back saved");
    assert.equal(await page.evaluate(() => __autosaves), 0, "nor does a clean folder open or a tab switch from it");
    // Opening a DXF directly also needs a board workflow in a native folder.
    const opened = await page.evaluate(async () => {
      const line = "0\nSECTION\n2\nENTITIES\n0\nLINE\n8\nOUTLINE\n10\n0\n20\n0\n11\n20\n21\n8\n0\nENDSEC\n0\nEOF\n";
      return WaffleNavHost.openFiles([new File([line], "Outline.dxf")], {into:true});
    });
    assert.ok(opened, "the folder's board accepts the translated DXF");
    await page.locator('[data-tool-surface="board-shape"]').getByLabel("Import as", {exact:true}).waitFor();
    assert.equal(await page.evaluate(() => WaffleNavHost.isDirty()), false, "previewing the imported shape is read-only");
    assert.deepEqual(errors, []);
    console.log("PASS project switch: workspace tabs and a clean folder open announce one change; revision chip, Datasheet panel, Constraint Manager (its cell edit kept; closed when its board is deleted) and tab saved state follow; nothing turns unsaved");
  } finally { await page.close(); }
}

// The command dispatcher has already loaded each workflow. Pause the dialog's own
// lazy load and move focus before it resumes, even when both projects have the same IDs.
async function delayedDialogs(page) {
  const failures = await page.evaluate(async () => {
    const h = WaffleNavHost, lazy = WaffleLazy, failures = [];
    const project = WaffleParts.example();
    const board = project.documents.find(d => d.kind === "pcb"), sheet = project.documents.find(d => d.kind === "schematic");
    const click = (dialog, label) => [...dialog.querySelectorAll("button")].find(b => b.textContent === label).click();
    const dialogs = [
      ["stackup", "Layer stack manager"], ["viaTemplates", "Via templates"], ["fabProfiles", "Fab profiles"],
      ["rule-sets", "Design rule sets"], ["teardrops", "Teardrops"], ["via-stubs", "Via stub report"],
      ["variants", "Variant management"], ["fab-outputs", "Fabrication outputs"], ["print", "Print"],
      ["step", "Export 3D model"], ["autoroute", "Autorouter"], ["fanout", "Fanout options"], ["length", "Length tuning"],
      ["hdi-setup", "HDI via setup"], ["logo", "Logo creator"], ["blocks", "Layout blocks"], ["annotate", "Annotate schematics", sheet],
      ["dynamic-connector-pins", "Dynamic connector pins", sheet], ["table", "Edit table", sheet],
      ["multichannel", "Multichannel", sheet], ["paste-array", "Paste array"]
    ];
    await lazy.need(["WaffleUIKit", "WaffleEditorWorkflows", "WaffleTableEditor", ...dialogs.flatMap(([action,,doc = board]) => lazy.forAction(action, doc.kind))]);
    await WafflePrefs.set("butter.tables", true);
    const {part} = WaffleDynamicSymbol.place(project, sheet, [0, 0]);
    const table = WaffleSheetWidgets.make("table", [0, 0]);
    table.widget.state = WaffleTableData.create(2, 2);
    sheet.items.push(table);
    const copy = Waffle.clone(project);
    copy.name = "Other";
    await h.openProject(project, {dirty:false, forceNewSlot:true});
    const owner = h.activeProjectId();
    await h.openProject(copy, {dirty:false, forceNewSlot:true});
    const other = h.activeProjectId();
    if (owner === other) throw Error("Expected distinct project sessions");
    for (const [action, title, doc = board] of dialogs) {
      await h.activateProject(other);
      await h.selectDocument(doc.id);
      for (const target of ["project", "document", "unchanged"]) {
        await h.activateProject(owner);
        await h.selectDocument(doc.id);
        if (h.activeProjectId() !== owner || h.currentId() !== doc.id) throw Error("Expected the requesting document");
        if (action === "dynamic-connector-pins") h.select([part.id], part.id);
        if (action === "paste-array") {
          const id = board.items.find(i => i.kind === "part").id;
          h.select([id], id);
          h.act("copy");
          while (!h.clipboard()) await new Promise(requestAnimationFrame);   // (the first copy loads its code)
        }
        let resume;
        globalThis.WaffleLazy = {...lazy, need:(name, opts) => name === "WaffleUIKit"
          ? new Promise(resolve => { resume = resolve; }) : lazy.need(name, opts)};
        try {
          if (action === "table") WaffleTableEditor.open(h, sheet.id, table.id);
          else h.act(action);
        } finally { globalThis.WaffleLazy = lazy; }
        if (!resume) throw Error(action + " did not reach its dialog load");
        const destination = target === "document" ? (doc === board ? sheet : board) : doc;
        if (target === "project") await h.activateProject(other);
        if (target === "document") await h.selectDocument(destination.id);
        if (h.activeProjectId() !== (target === "project" ? other : owner) ||
            h.currentId() !== destination.id) throw Error("Unexpected focus for " + target);
        resume(WaffleUIKit);
        await new Promise(requestAnimationFrame);
        const dialog = document.querySelector("dialog[open]");
        if (target === "unchanged" ? !dialog?.innerText.startsWith(title) : dialog) failures.push(action + " / " + target);
        dialog?.close();
      }
    }
    // Undo keeps the same session and document ID but replaces the board a preview targeted.
    await h.selectDocument(board.id);
    const unrouted = {...board, items: board.items.filter(i => i.kind === "part")};
    h.edit(() => { project.documents[project.documents.indexOf(board)] = unrouted; },
      "Clear routing", [{doc: board, items: board.items}]);
    h.act("fanout");
    await new Promise(requestAnimationFrame);
    const dialog = document.querySelector("dialog.ar-fanout[open]");
    click(dialog, "Preview");
    if (!/Preview: [1-9]/.test(dialog.innerText)) throw Error("Expected a nonempty fanout preview");
    const count = unrouted.items.length;
    h.act("undo");
    if (h.doc() === unrouted || h.doc().id !== board.id) throw Error("Expected Undo to restore a different board object");
    const restored = h.doc().items.length;
    click(dialog, "Fanout");
    if (unrouted.items.length !== count || h.doc().items.length !== restored ||
        !dialog.innerText.includes("The board changed. Review the preview again.")) failures.push("fanout / stale preview after undo");
    dialog.close();
    return failures;
  });
  assert.deepEqual(failures, [], "a delayed dialog opens only on its requesting project and document");
}

// Pause the workbench's own loads after command dispatch. Copies share all saved IDs.
async function workbench(page) {
  const {calls, other} = await page.evaluate(async () => {
    const h = WaffleNavHost, lazy = WaffleLazy, calls = [];
    const p = WaffleParts.example(), q = Waffle.clone(p), board = p.documents.find(d => d.kind === "pcb");
    await h.openProject(p, {dirty:false, forceNewSlot:true});
    const owner = h.activeProjectId();
    await h.openProject(q, {dirty:false, forceNewSlot:true});
    const other = h.activeProjectId();
    await h.selectDocument(board.id);
    if (owner === other) throw Error("Expected distinct project sessions");
    await WafflePrefs.set("butter.datasheets", true);
    await lazy.need(["WaffleCatalogue", "WaffleBoardShapeUI", "WaffleDatasheetReader", "WaffleEditorWorkflows"]);
    // Discard import data is offered while the project retains some.
    const reports = await lazy.need("WaffleImportReports");
    const patchedReports = {...reports, retained: () => [{}]};
    globalThis.WaffleImportReports = patchedReports;
    WaffleKernelHost.provide("importReports", patchedReports);
    const archive = {save: () => calls.push("save"), discard: () => calls.push("discard")};
    for (const switchProject of [true, false]) {
      await h.activateProject(owner);
      await h.selectDocument(board.id);
      const pending = [];
      globalThis.WaffleLazy = {...lazy, need(name, opts) {
        if (name === "WaffleCatalogue" || name === "WaffleProjectArchiveUI")
          return new Promise(resolve => pending.push(() => resolve(name === "WaffleCatalogue" ? WaffleCatalogue : archive)));
        return lazy.need(name, opts);
      }};
      try {
        h.act("library-catalogue");
        h.act("save-project-zip");
        h.act("discard-import-data");
      } finally { globalThis.WaffleLazy = lazy; }
      if (pending.length !== 3) throw Error("Expected three paused commands, got " + pending.length);
      if (switchProject) await h.activateProject(other);
      for (const resume of pending) resume();
      await Promise.resolve();
      const catalogue = document.querySelector("dialog.cat-dialog[open]");
      if (catalogue) { calls.push("catalogue"); catalogue.close(); }
      if (switchProject && calls.length) throw Error("Replayed on the copy: " + calls);
    }

    globalThis.WaffleImportReports = reports;
    WaffleKernelHost.provide("importReports", reports);

    // A different selected part can reuse the very same Datasheet row.
    const reader = WaffleDatasheetReader;
    globalThis.WaffleDatasheetReader = {...reader, openForSelection: () => calls.push(h.selection()[0])};
    try {
      const [a, b] = h.doc().items.filter(i => i.kind === "part");
      h.select([a.id], a.id);
      h.flushChrome();
      await new Promise(requestAnimationFrame);
      const row = document.querySelector("[data-butter-datasheet] button");
      row.click();
      h.select([b.id], b.id);
      await lazy.need("WaffleDatasheetReader");
      if (calls.includes(b.id)) throw Error("Opened the reader for a replacement selection");
      document.querySelector("[data-butter-datasheet] button").click();
      await lazy.need("WaffleDatasheetReader");
      if (calls.pop() !== b.id) throw Error("Current datasheet request was lost");
    } finally { globalThis.WaffleDatasheetReader = reader; }
    h.select([]);
    return {calls, other};
  });
  assert.deepEqual(calls, ["save", "discard", "catalogue"]);

  for (const stale of [true, false]) {
    await page.evaluate(() => {
      WaffleNavHost.flushChrome();
      const summary = [...document.querySelectorAll("#inspector summary")].find(s => s.textContent.trim() === "Document settings");
      if (!summary.parentElement.open) summary.click();
    });
    await page.locator("#inspector button").filter({hasText: "Edit perimeter"}).evaluate(button => button.click());
    const dialog = page.locator('dialog[open][aria-label="Board perimeter"]');
    await dialog.locator("textarea").fill("0, 0\n44, 0\n44, 30\n0, 30");
    if (stale) await page.evaluate(() => {
      const h = WaffleNavHost, d = h.doc();
      h.edit(() => { d.outline = [[0,0],[54,0],[54,30],[0,30]]; });
    });
    await dialog.getByRole("button", {name: "Apply"}).click();
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().outline[1][0]), stale ? 54 : 44);
  }
  // A trusted drop declined by the optional receiver may reach the normal file
  // opener only on the session and authored revision that received it.
  const point = await page.evaluate(async () => {
    await WafflePrefs.set("butter.drop", true);
    const [drop, files] = await WaffleLazy.need(["WaffleDropEditor", "WaffleEditorFiles"]);
    const opened = [];
    globalThis.WaffleDropEditor = {...drop, handle: () => new Promise(resolve => {
      globalThis.declineDrop = async () => {
        delete globalThis.declineDrop;
        resolve(false);
        await new Promise(requestAnimationFrame);
        return opened;
      };
    })};
    globalThis.WaffleEditorFiles = {...files, open: selection => { opened.push(selection[0].name); return false; }};
    const rect = WaffleNavHost.canvas().getBoundingClientRect();
    return {x: rect.left + rect.width / 2, y: rect.top + rect.height / 2};
  });
  const cdp = await page.context().newCDPSession(page);
  for (const change of ["project", "revision", "none"]) {
    for (const type of ["dragEnter", "dragOver", "drop"]) await cdp.send("Input.dispatchDragEvent", {
      type, ...point, data: {items: [], files: [path.join(__dirname, "../fixtures/butter-acceptance/drop/input.kicad_pcb")], dragOperationsMask: 1}
    });
    await page.waitForFunction(() => !!globalThis.declineDrop);
    const files = await page.evaluate(async ({change, other}) => {
      const h = WaffleNavHost;
      if (change === "project") {
        await h.activateProject(other);
        if (h.activeProjectId() !== other) throw Error("Expected a different project");
      }
      if (change === "revision") h.edit(() => { h.doc().name += " revised"; });
      return declineDrop();
    }, {change, other});
    assert.deepEqual(files, change === "none" ? ["input.kicad_pcb"] : [], "declined drop after " + change);
  }
}

// Two projects whose boards share a document id and differ by 20 vias, and a poured board in live mode.
async function edits(browser) {
  const page = await browser.newPage({viewport: {width: 1400, height: 900}, reducedMotion: "no-preference"});
  const errors = []; page.on("pageerror", e => errors.push(e.message)); page.setDefaultTimeout(30000);
  await page.addInitScript({path: path.join(__dirname, "../pcb/dense-board.js")});
  // tileRebuild uses numbered calls. The unnumbered clear on project teardown releases the previous preview.
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    globalThis.__tilePosts = 0;
    Worker.prototype.postMessage = function(m, ...rest) { if (m?.id != null && (m.op === "init" || m.op === "clear")) __tilePosts++; return post.call(this, m, ...rest); };
  });
  try {
    await page.goto(url);
    await page.getByRole("button", {name: "Continue to editor", exact: true}).click();
    await page.evaluate(async () => {
      const H = WaffleNavHost, wait = ms => new Promise(r => setTimeout(r, ms));
      await WaffleLazy.need(["WaffleCamera", "WaffleMotion", "WaffleConstraints", "WaffleRules", "WafflePCBDrawUI", "WafflePolygonPour"]);
      const PP = WafflePolygonPour, poured = Waffle.project("Poured", WaffleParts.catalogue), {d} = makeWaffleBenchmarkBoard(20);
      poured.documents = poured.documents.map(x => x.kind === "pcb" ? d : x);
      d.items.push(PP.make([[1, 1], [45, 1], [45, 33], [1, 33]], {layer: "Top", net: "GND", pourIndex: 0, removeDeadCopper: false}));
      await H.replaceProject(poured, {force: true}); H.selectDocument(d.id);
      PP.live.setMode("live");
      H.edit(() => PP.apply(H.doc(), H.defs(), {project: H.project()}));
      await wait(1500);
      const alpha = WaffleParts.example(); alpha.name = "Alpha";
      const beta = structuredClone(alpha); beta.name = "Beta";
      const board = beta.documents.find(x => x.kind === "pcb");
      for (let i = 0; i < 20; i++) board.items.push({id: "extra" + i, kind: "via", x: 5 + i, y: 5, diameter: .6, drill: .3, layer: "Multi"});
      for (const p of [alpha, beta]) { await H.openProject(p, {copy: true, dirty: false, forceNewSlot: true}); H.selectDocument(board.id); }
    });
    const tab = name => page.evaluate(async name => {
      const H = WaffleNavHost, PP = WafflePolygonPour;
      const last = PP.live.last;
      let edits = 0;
      const off = H.onEdit(() => edits++);
      __tilePosts = 0;
      await H.activateProject(H.projects().find(p => p.name === name).id);
      const fade = !!WaffleMotion._fx.fade, revision = H.revision(), copper = H.doc().pcbDrawing?.pours;
      await new Promise(r => setTimeout(r, 600));
      off();
      // Restoring poured copper may warm a cold preview. Neither warmup nor a switch can edit the design.
      return {project: H.project().name, fade, alert: WaffleCamera.alertTarget()?.kind ?? null, edits,
        rebuiltEmpty: !copper && __tilePosts > 0, repoured: PP.live.last !== last || copper !== H.doc().pcbDrawing?.pours,
        revisionChanged: revision !== H.revision()};
    }, name);
    const still = name => ({project: name, fade: false, alert: null, edits: 0, rebuiltEmpty: false, repoured: false, revisionChanged: false});
    // Beta in front with a part selected, the pointer on the canvas: an edit would leave a "last edit" here.
    const box = await page.locator("#canvas").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.evaluate(() => WaffleNavHost.select([WaffleNavHost.doc().items.find(i => i.kind === "part").id]));
    assert.deepEqual(await tab("Alpha"), still("Alpha"), "a switch between boards of one document id plays no cross-fade and leaves no last edit");
    assert.deepEqual(await tab("Beta"), still("Beta"), "nor back");
    assert.deepEqual(await tab("Poured"), still("Poured"), "a poured board in live mode retains its copper without a repour");
    // A Constraint Manager open on Beta closes when Alpha, whose board has the same id, comes to the front.
    await tab("Beta");
    await page.evaluate(() => WaffleNavHost.act("constraints"));
    const manager = page.locator(".cm-tool:has(.cm-search)");
    await manager.waitFor();
    await tab("Alpha");
    await manager.waitFor({state: "detached"}).catch(() => assert.fail("the Constraint Manager of Beta closes on Alpha's board of the same id"));
    const frames = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
    const alert = () => page.evaluate(() => WaffleCamera.alertTarget()?.kind ?? null);
    const selectPart = () => page.evaluate(() => WaffleNavHost.select([WaffleNavHost.doc().items.find(i => i.kind === "part").id]));
    // An edit in the project left, in the switch's task, is not a last edit of the one shown (Alpha, with a part
    // selected): a plain edit, and a Constraint Manager cell being edited, which leaving commits.
    await tab("Alpha"); await selectPart();
    await tab("Beta");
    await page.evaluate(async () => {
      const H = WaffleNavHost, d = H.doc(), part = d.items.find(i => i.kind === "part");
      H.edit(() => { part.x += 1; }, "Move", [{doc: d, items: [part]}]);
      await H.activateProject(H.projects().find(p => p.name === "Alpha").id);
    });
    await frames();
    assert.equal(await alert(), null, "an edit of the project left is not the last edit of the one shown");
    await tab("Beta");
    const cell = manager.locator("td.editable").first();
    await page.evaluate(() => WaffleNavHost.act("constraints"));
    await manager.waitFor();
    await cell.dblclick();
    await page.keyboard.type("0.44");
    const undo = () => page.evaluate(() => WaffleNavHost.undoSteps().history.length);
    const steps = await undo();
    await tab("Alpha");
    assert.equal(await alert(), null, "nor is a Constraint Manager cell committed by leaving");
    await tab("Beta");
    assert.equal(await undo(), steps + 1, "the cell was committed to Beta");
    // A value that does not read is dropped on leaving, as on blur, with nothing written to the closing card.
    await page.evaluate(() => WaffleNavHost.act("constraints"));
    await manager.waitFor();
    await cell.dblclick();
    await page.keyboard.type("abc");
    await manager.evaluate(d => { globalThis.__writes = 0; new MutationObserver(r => { __writes += r.length; }).observe(d.closest(".ui-tool-surface").querySelector(".cm-status"), {childList: true, characterData: true, subtree: true, attributes: true}); });
    await tab("Alpha");
    await manager.waitFor({state: "detached"});
    assert.equal(await page.evaluate(() => __writes), 0, "leaving drops an unreadable cell with no error on the closing card");
    await tab("Beta");
    assert.equal(await undo(), steps + 1, "and commits nothing");
    // An edit and its project shown again (a workspace window's refresh) in one frame reach an edit-only frame
    // listener as the edit.
    const framed = await page.evaluate(async () => {
      const H = WaffleNavHost, d = H.doc(), part = d.items.find(i => i.kind === "part"), seen = [];
      const off = H.onEdit(detail => seen.push(detail?.source ?? "edit"), {frame: true});
      H.edit(() => { part.x += 1; }, "Move", [{doc: d, items: [part]}]);
      await H.replaceProject(structuredClone(H.project()), {force: true, dirty: false, workspaceMirror: true, document: H.currentId()});
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      off();
      return seen;
    });
    assert.deepEqual(framed, ["edit"], "an edit then a refresh of its project reach the frame as the edit");
    // A refused edit (a released revision reverts a placement at its change) is announced once, as shown.
    await page.evaluate(async () => {
      const H = WaffleNavHost;
      await WaffleLazy.need("WaffleRevisions");
      globalThis.__parts = H.doc().items.filter(i => i.kind === "part").length;
      H.placeDef([...H.defs().values()].find(d => d.footprint || d.footprints?.length), "pcb");
      H.project().revision = {letter: "A", status: "released"}; // (released meanwhile: on a released board no placement starts)
      globalThis.__refused = []; globalThis.__offRefused = H.on("change", d => __refused.push(d?.shown ? "shown" : "edit"));
    });
    await page.mouse.click(box.x + box.width * .3, box.y + box.height * .3);
    await frames();
    const refused = await page.evaluate(() => {
      const H = WaffleNavHost; __offRefused(); H.setTool("select");
      const out = {events: __refused, placed: H.doc().items.filter(i => i.kind === "part").length - __parts};
      delete H.project().revision;
      return out;
    });
    assert.deepEqual(refused, {events: ["shown"], placed: 0}, "a released revision puts the placement back and announces it as shown");
    // So does a workspace window, which sends the placement to its writer and shows it when the writer replies.
    await page.evaluate(() => {
      const H = WaffleNavHost, copy = p => JSON.parse(JSON.stringify(p)), saved = globalThis.WaffleProjectWindowClient;
      globalThis.__parts = H.doc().items.filter(i => i.kind === "part").length; globalThis.__sent = 0;
      globalThis.__restoreClient = () => { globalThis.WaffleProjectWindowClient = saved; };
      globalThis.WaffleProjectWindowClient = {isMirror: () => true, copyProject: copy, submit: () => { __sent++; return Promise.resolve(true); },
        forward: () => Promise.resolve(true), visibleTabs: t => t, probeHere: () => false, routeProbe: () => false};
      H.placeDef([...H.defs().values()].find(d => d.footprint || d.footprints?.length), "pcb");
      globalThis.__refused = []; globalThis.__offRefused = H.on("change", d => __refused.push(d?.shown ? "shown" : "edit"));
    });
    await page.mouse.click(box.x + box.width * .3, box.y + box.height * .3);
    await frames();
    const mirrored = await page.evaluate(() => {
      const H = WaffleNavHost; __offRefused(); H.setTool("select"); __restoreClient();
      return {events: __refused, placed: H.doc().items.filter(i => i.kind === "part").length - __parts, sent: __sent};
    });
    assert.deepEqual(mirrored, {events: ["shown"], placed: 0, sent: 1}, "a workspace window sends the placement on and announces its own copy put back as shown");
    // Associative dimensions follow their objects when a project opens, as after an edit; a workspace tab brings
    // its project back as it was left, with no change to dimensions, unsaved state or Undo.
    const dims = await page.evaluate(async () => {
      const H = WaffleNavHost, D = WafflePCBDraw, p = WaffleParts.example(); p.name = "Dims";
      const board = p.documents.find(x => x.kind === "pcb");
      board.items.push({id: "dv1", kind: "via", x: 0, y: 0, diameter: .8, drill: .4, layer: "Multi"}, {id: "dv2", kind: "via", x: 15, y: 0, diameter: .8, drill: .4, layer: "Multi"},
        D.dimensionItem("linear", [[0, 0], [10, 0]], {offset: -3, refs: [{id: "dv1"}, {id: "dv2"}], id: "dim1"}));
      await H.openProject(p, {copy: true, dirty: false, forceNewSlot: true}); H.selectDocument(board.id);
      const value = () => Math.round(D.dimensionGeometry(H.doc().items.find(i => i.id === "dim1")).value);
      const opened = value();
      H.doc().items.find(i => i.id === "dv2").x = 20; // moved with no edit
      await H.activateProject(H.projects().find(x => x.name === "Alpha").id);
      const steps = () => H.undoSteps().history.length, undo = steps();
      await H.activateProject(H.projects().find(x => x.name === "Dims").id);
      return {opened, back: value(), dirty: H.isDirty(), undo: steps() - undo};
    });
    assert.deepEqual(dims, {opened: 15, back: 15, dirty: false, undo: 0}, "a project opened has its dimensions followed; a tab brought back does not");
    // An edit still does all three.
    await tab("Alpha");
    const edited = await page.evaluate(async () => {
      const H = WaffleNavHost, part = H.doc().items.find(i => i.kind === "part");
      H.select([part.id]); H.edit(() => { part.x += 1; }, "Move", [{doc: H.doc(), items: [part]}]);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return WaffleCamera.alertTarget()?.kind ?? null;
    });
    assert.equal(edited, "edit", "an edit leaves its place for Jump to Alert");
    // Alpha and Beta have the same document IDs. A pending action belongs to its
    // project and tab, and cannot suppress a fresh request on another tab.
    const replay = await page.evaluate(async () => {
      const H = WaffleNavHost, L = WaffleLazy, workflows = globalThis.WaffleEditorWorkflows;
      const ran = [], waiting = [], record = () => ran.push([H.project().name, H.doc().kind]);
      H.registerAction("delayed-test", record);
      globalThis.WaffleEditorWorkflows = undefined;
      globalThis.WaffleLazy = {...L,
        forAction: (a, kind) => a === "delayed-test" ? [a] : L.forAction(a, kind),
        need: (name, opts) => name === "WaffleEditorWorkflows" || name[0] === "delayed-test"
          ? new Promise(resolve => waiting.push(resolve)) : L.need(name, opts)};
      try {
        H.act("drc");
        H.act("delayed-test");
        await H.activateProject(H.projects().find(p => p.name === "Beta").id);
        H.act("drc");
        await H.selectDocument(H.project().documents.find(d => d.kind === "schematic").id);
        H.act("delayed-test");
        H.act("delayed-test");
        globalThis.WaffleLazy = L;
        globalThis.WaffleEditorWorkflows = {open: record};
        for (const resolve of waiting) resolve();
        await Promise.resolve();
        return {loads: waiting.length, ran};
      } finally {
        globalThis.WaffleLazy = L;
        globalThis.WaffleEditorWorkflows = workflows;
      }
    });
    assert.deepEqual(replay, {loads: 4, ran: [["Beta","schematic"]]}, "only the newly requested action runs once");
    // Even the edit counter matches on newly opened copies. A durable binary export
    // can only mark its own copy clean and a late Release module cannot open on another.
    const ownership = await page.evaluate(async () => {
      const H = WaffleNavHost, L = WaffleLazy, p = WaffleParts.example();
      p.documents = p.documents.filter(d => d.kind === "pcb");
      const open = name => H.openProject({...Waffle.clone(p), name}, {copy:true, dirty:true, forceNewSlot:true});
      await open("Export owner");
      const owner = H.activeProjectId();
      await L.need(["WaffleDesignReview", "WaffleEditorWorkflows", "WaffleOutputJobs"]);
      for (const action of ["export", "output-jobs"]) {
        const needs = L.forAction(action, "pcb");
        if (needs) await L.need(needs);
      }
      const review = WaffleDesignReview, release = globalThis.WaffleReleaseUI;
      const saved = {documentId:H.currentId(), revision:H.revision(), durable:true};
      let ctx, finish, opened = false;
      try {
        globalThis.WaffleDesignReview = {...review, exportDesign:c => { ctx = c; }};
        globalThis.WaffleReleaseUI = undefined;
        globalThis.WaffleLazy = {...L, need:(name, opts) => name === "WaffleReleaseUI"
          ? new Promise(resolve => { finish = () => resolve({open:() => { opened = true; }}); }) : L.need(name, opts)};
        H.act("export");
        H.act("output-jobs");
        await open("Other copy");
        ctx.onBinaryCopySaved(saved);
        finish();
        await Promise.resolve();
        const matching = H.currentId() === saved.documentId && H.revision() === saved.revision;
        const dirty = H.isDirty();
        await H.activateProject(owner);
        ctx.onBinaryCopySaved(saved);
        return {matching, dirty, opened, ownerClean:!H.isDirty()};
      } finally {
        globalThis.WaffleLazy = L;
        globalThis.WaffleReleaseUI = release;
        globalThis.WaffleDesignReview = review;
      }
    });
    assert.deepEqual(ownership, {matching:true, dirty:true, opened:false, ownerClean:true});
    const preview = await page.evaluate(async () => {
      const H = WaffleNavHost, L = WaffleLazy;
      await L.need("WaffleReleaseUI");
      const release = WaffleRelease, print = globalThis.WafflePrint, generated = [];
      let resume;
      try {
        globalThis.WafflePrint = undefined;
        globalThis.WaffleLazy = {...L, need:(name, opts) => name === "WafflePrint"
          ? new Promise(resolve => { resume = resolve; }) : L.need(name, opts)};
        globalThis.WaffleRelease = {...release, generate(project) { generated.push(project.name); throw Error("stale preview"); }};
        const dialog = WaffleReleaseUI.open({project:H.project(), currentProject:H.project}, {job:"Full release"});
        await H.activateProject(H.projects().find(p => p.name === "Other copy").id);
        resume();
        await new Promise(r => requestAnimationFrame(r));
        dialog.close();
        return generated;
      } finally {
        globalThis.WafflePrint = print;
        globalThis.WaffleLazy = L;
        globalThis.WaffleRelease = release;
      }
    });
    assert.deepEqual(preview, [], "a switch cancels waiting previews before generation");
    // First save replaces the in-memory design with a folder. Unlike a parked
    // tab, the old design cannot become active again to resume pre-flight.
    await page.evaluate(async () => {
      const H = WaffleNavHost;
      await H.openProject(Waffle.project("Bench", []), {dirty:true, forceNewSlot:true});
      H.act("output-jobs");
    });
    const release = page.locator("dialog.rel-dialog[open]");
    await release.getByRole("tab", {name:"Pre-flight"}).click();
    await release.getByRole("button", {name:"Save for Saved and committed"}).click();
    await page.waitForFunction(() => !!WaffleNavHost.folderProject() && !WaffleNavHost.isDirty());
    assert.equal(await release.count(), 0, "first save dismisses the replaced design's release checks");
    await delayedDialogs(page);
    await workbench(page);
    assert.deepEqual(errors, []);
    console.log("PASS project switch edits nothing: no repour, no cross-fade, no last edit (nor from the project left); a Constraint Manager closes on a board of the same id, an unreadable cell dropped quietly; edit then refresh framed as the edit; a refused edit shown; dimensions follow an open, not a tab");
  } finally { await page.close(); }
}

if (require.main === module) (async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ?
    {executablePath: process.env.CHROME} : {channel: "chrome"});
  try { await module.exports(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
