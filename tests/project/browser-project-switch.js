"use strict";
// A project switch that edits nothing still tells the modules (#378): switching workspace tabs and opening a
// clean .waffle folder end with one "change" after their "replace", like every other switch, so what refreshes
// on "change" follows: the revision chip and the Datasheet panel show the project now in front, a Constraint
// Manager open on the project left behind closes (a cell being edited in it committed first), and the tabs know
// which documents an edit changed, also on a project just opened clean. The switch stays a switch: nothing turns
// unsaved, no Undo step, no autosave, and what works only after edits (onEdit) does not run: no live-pour tile
// rebuild, no cross-fade, no "last edit" for Jump to Alert. (The writer's windows: window-workspace.cjs.)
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
    const manager = page.locator("dialog[open]:has(.cm-search)"), cell = manager.locator("td.editable").first();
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
    await page.evaluate(() => { document.querySelector("dialog[open]:has(.cm-search)").close(); WaffleNavHost.act("undo"); __events.length = 0; __dirtied = 0; });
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
    console.log("PASS project switch: workspace tabs and a clean folder open announce one change; revision chip, Datasheet panel, Constraint Manager (its cell edit kept) and tab saved state follow; nothing turns unsaved");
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
    const manager = page.locator("dialog[open]:has(.cm-search)");
    await manager.waitFor();
    await tab("Alpha");
    await manager.waitFor({state: "detached"}).catch(() => assert.fail("the Constraint Manager of Beta closes on Alpha's board of the same id"));
    // An edit still does all three.
    const edited = await page.evaluate(async () => {
      const H = WaffleNavHost, part = H.doc().items.find(i => i.kind === "part");
      H.select([part.id]); H.edit(() => { part.x += 1; }, "Move", [{doc: H.doc(), items: [part]}]);
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return WaffleCamera.alertTarget()?.kind ?? null;
    });
    assert.equal(edited, "edit", "an edit leaves its place for Jump to Alert");
    assert.deepEqual(errors, []);
    console.log("PASS project switch edits nothing: no live-pour tile rebuild or repour, no cross-fade, no last edit; a Constraint Manager closes on a board of the same id");
  } finally { await page.close(); }
}

if (require.main === module) (async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ?
    {executablePath: process.env.CHROME} : {channel: "chrome"});
  try { await module.exports(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
