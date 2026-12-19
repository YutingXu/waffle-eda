"use strict";
// A project switch that edits nothing still tells the modules (#378): switching workspace tabs and opening a
// clean .waffle folder end with one "change" after their "replace", like every other switch, so what refreshes
// on "change" follows: the revision chip and the Datasheet panel show the project now in front, a Constraint
// Manager open on the project left behind closes (a cell being edited in it committed first), and the tabs know
// which documents an edit changed, also on a project just opened clean. The switch stays a switch: nothing turns
// unsaved, no Undo step, no autosave, and what works only after edits (onEdit) does not run: no live-pour tile
// rebuild, no cross-fade, no "last edit" for Jump to Alert, also from an edit of the project left in the switch's
// task. Opening a project still has its associative dimensions follow their objects; a refused edit is announced as
// shown. (The writer's windows: window-workspace.cjs.)
const assert = require("node:assert/strict"), path = require("node:path"), {pathToFileURL} = require("node:url");
const url = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;

module.exports = async function projectSwitch(browser) {
  await views(browser);
  await edits(browser);
};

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
    assert.deepEqual(errors, []);
    console.log("PASS project switch: workspace tabs and a clean folder open announce one change; revision chip, Datasheet panel, Constraint Manager (its cell edit kept; closed when its board is deleted) and tab saved state follow; nothing turns unsaved");
  } finally { await page.close(); }
}

// Two projects whose boards share a document id and differ by 20 vias, and a poured board in live mode.
async function edits(browser) {
  const page = await browser.newPage({viewport: {width: 1400, height: 900}, reducedMotion: "no-preference"});
  const errors = []; page.on("pageerror", e => errors.push(e.message)); page.setDefaultTimeout(30000);
  await page.addInitScript({path: path.join(__dirname, "../pcb/dense-board.js")});
  // Worker messages that start the live-pour tile preview over (polygon-pour.js tileRebuild), counted from the
  // first worker on.
  await page.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    globalThis.__tilePosts = 0;
    Worker.prototype.postMessage = function(m, ...rest) { if (m?.op === "init" || m?.op === "clear") __tilePosts++; return post.call(this, m, ...rest); };
  });
  try {
    await page.goto(url);
    await page.getByRole("button", {name: "Continue to editor", exact: true}).click();
    await page.evaluate(async () => {
      const H = WaffleNavHost, wait = ms => new Promise(r => setTimeout(r, ms));
      await WaffleLazy.need(["WaffleCamera", "WaffleMotion", "WaffleConstraints", "WaffleRules", "WafflePCBDraw", "WafflePolygonPour"]);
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
      let pours = 0; const poll = setInterval(() => { if (PP.live.running) pours++; }, 5);
      __tilePosts = 0;
      await H.activateProject(H.projects().find(p => p.name === name).id);
      const fade = !!WaffleMotion._fx.fade;
      await new Promise(r => setTimeout(r, 600));
      clearInterval(poll);
      return {project: H.project().name, fade, alert: WaffleCamera.alertTarget()?.kind ?? null, tiles: __tilePosts, pours};
    }, name);
    const still = name => ({project: name, fade: false, alert: null, tiles: 0, pours: 0});
    // Beta in front with a part selected, the pointer on the canvas: an edit would leave a "last edit" here.
    const box = await page.locator("#canvas").boundingBox();
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
    await page.evaluate(() => WaffleNavHost.select([WaffleNavHost.doc().items.find(i => i.kind === "part").id]));
    assert.deepEqual(await tab("Alpha"), still("Alpha"), "a switch between boards of one document id plays no cross-fade and leaves no last edit");
    assert.deepEqual(await tab("Beta"), still("Beta"), "nor back");
    assert.deepEqual(await tab("Poured"), still("Poured"), "a poured board in live mode keeps its tile preview and repours nothing");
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
      H.project().revision = {letter: "A", status: "released"};
      globalThis.__parts = H.doc().items.filter(i => i.kind === "part").length;
      H.placeDef([...H.defs().values()].find(d => d.footprint || d.footprints?.length), "pcb");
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
    assert.deepEqual(errors, []);
    console.log("PASS project switch edits nothing: no live-pour tile rebuild or repour, no cross-fade, no last edit (nor from the project left); a Constraint Manager closes on a board of the same id, an unreadable cell dropped quietly; edit then refresh framed as the edit; a refused edit shown; dimensions follow an open, not a tab");
  } finally { await page.close(); }
}

if (require.main === module) (async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ?
    {executablePath: process.env.CHROME} : {channel: "chrome"});
  try { await module.exports(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
