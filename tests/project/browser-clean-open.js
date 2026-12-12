"use strict";
// A project opened without changes stays saved (#362): the demo from Home, a clean copy over a released
// project, a foreign import over the Starter and a .waffle folder open with no unsaved marker, no autosave
// asked by derived data and nothing to undo but the Open itself. A derived change still reaches a folder's
// Save (a generic part's definition, a numeric field, a refill's marker) while live pour copper does not,
// a clean copy is written to its new autosave slot so Reopen last project finds it, and Close Project of
// a clean project asks nothing.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), {pathToFileURL} = require("node:url");
const url = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;
const kicad = fs.readFileSync(path.join(__dirname, "../fixtures/import/review/proto/p.kicad_pcb"), "utf8");

async function boot(browser, start) {
  const page = await browser.newPage({viewport: {width: 1400, height: 900}, reducedMotion: "reduce"});
  page.errors = []; page.on("pageerror", e => page.errors.push(e.message)); page.setDefaultTimeout(10000);
  await page.goto(url);
  await watchDirty(page);
  if (start === "demo") {
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText: "Sensor board"}).waitFor();
  } else await page.getByRole("button", {name: "Continue to editor", exact: true}).click();
  await frames(page);
  return page;
}
const watchDirty = page => page.evaluate(() => { globalThis.__dirtied = 0; WaffleNavHost.on("dirty", d => { if (d) __dirtied++; }); });
const frames = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
const state = page => page.evaluate(() => {
  const H = WaffleNavHost;
  return {dirty: H.isDirty(), dirtied: __dirtied, starter: H.isStarter(), undo: H.undoSteps().history.length,
    autosave: H.activeSession()?.autosave?.pendingSeq ?? 0, folder: H.folderProject()?.dirty ?? null};
});

async function demo(browser) {
  const page = await boot(browser, "demo");
  try {
    assert.deepEqual({...await state(page), autosave: 0}, {dirty: false, dirtied: 0, starter: false, undo: 0, autosave: 0, folder: null},
      "the demo opens saved, never marked unsaved, with nothing to undo");
    // The copy has its own autosave slot, written once: it reopens at launch, and is in Recent once closed.
    for (let t = 0; !await page.evaluate(async () => (await WaffleAutosave.list()).some(m => m.name === "Sensor interface")); t++) {
      assert.ok(t < 60, "the demo is autosaved to its new slot"); await page.waitForTimeout(250);
    }
    await page.reload();
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project().name === "Sensor interface", null, {timeout: 15000})
      .catch(() => assert.fail("Reopen last project finds the clean demo"));
    await watchDirty(page);
    await frames(page);
    const opened = await state(page);
    assert.deepEqual({...opened, autosave: 0}, {dirty: false, dirtied: 0, starter: false, undo: 0, autosave: 0, folder: null}, "the restored copy is saved");
    // Derived data on a clean project leaves it saved: a library definition asks no autosave; a refill's
    // marker (persistDerived) is autosaved.
    await page.evaluate(() => {
      const H = WaffleNavHost, p = H.project(), def = {id: "clean-open-def", name: "Derived", symbol: {shapes: [], pins: []}};
      H.derive(() => { p.library.push(def); }, {touched: [{library: [def]}]});
    });
    await frames(page);
    assert.deepEqual(await state(page), opened, "a derived change leaves the project saved and asks no autosave");
    await page.evaluate(async () => {
      await WaffleLazy.need("WafflePourMarker");
      const H = WaffleNavHost, board = H.project().documents.find(d => d.kind === "pcb");
      H.derive(() => { WafflePourMarker.write(board.pcbDrawing ||= {annotations: {}}, ["clean-open-pour"]); },
        {source: "pours", touched: {doc: board, items: [], fields: ["pcbDrawing"]}, persistDerived: true});
    });
    await frames(page);
    assert.deepEqual(await state(page), {...opened, autosave: opened.autosave + 1}, "a kept derived change is autosaved and leaves the project saved");
    await page.evaluate(() => WaffleNavHost.act("close-project"));
    await page.waitForFunction(() => WaffleNavHost.isStarter(), null, {timeout: 5000})
      .catch(() => assert.fail("Close Project of a clean project asks nothing: " + document.querySelector("dialog[open]")?.textContent));
    assert.equal(await page.evaluate(() => WaffleNavHost.undoSteps().history.length), 0, "a closed project leaves nothing to undo");
    const recent = await page.evaluate(async () => { await WaffleAutosave.refreshRecent();
      return (await (await WaffleLazy.need("WaffleStartPage")).recent()).map(r => r.name); });
    assert.ok(recent.includes("Sensor interface"), "the closed demo is in Recent: " + recent);
    assert.deepEqual(page.errors, []);
  } finally { await page.close(); }
}

// A clean copy opened over a released (guarded) project: its checkpoint is the Undo of the Open.
async function released(browser) {
  const page = await boot(browser, "starter");
  try {
    const names = await page.evaluate(async () => {
      const H = WaffleNavHost, name = () => H.project().name;
      await WaffleLazy.need("WaffleRevisions");
      const a = WaffleParts.example(); a.name = "Released A"; a.revision = {letter: "A", status: "released"};
      await H.replaceProject(a, {copy: true, force: true});
      const b = WaffleParts.example(); b.name = "Fresh B"; delete b.revision;
      await H.replaceProject(b, {copy: true, dirty: false, force: true});
      const out = {opened: [name(), H.isDirty()]};
      H.selectDocument(H.project().documents.find(d => d.kind === "schematic").id);
      const label = {kind: "netlabel", id: "clean-open-label", x: 1.27, y: 2.54, text: "EDIT"};
      H.edit(() => { H.doc().items.push(label); }, "Add label", [label]);
      H.act("undo"); out.undo1 = [name(), H.doc().items.includes(label)];
      H.act("undo"); out.undo2 = name();
      return out;
    });
    assert.deepEqual(names, {opened: ["Fresh B", false], undo1: ["Fresh B", false], undo2: "Released A"}, "Undo takes the edit, then the Open");
    assert.deepEqual(page.errors, []);
  } finally { await page.close(); }
}

// A foreign import replaces the unedited Starter without an Undo step back to it.
async function starterImport(browser) {
  const page = await boot(browser, "starter");
  try {
    const out = await page.evaluate(async text => {
      const H = WaffleNavHost;
      const ok = await H.openFiles([new File([text], "p.kicad_pcb", {type: "text/plain"})]);
      return {ok, name: H.project().name, undo: H.undoSteps().history.length};
    }, kicad);
    assert.deepEqual(out, {ok: true, name: "p", undo: 0}, "the import starts from an empty Undo history");
    assert.deepEqual(page.errors, []);
  } finally { await page.close(); }
}

// A .waffle folder (the browser's own folder volume) opens saved. Derived changes made before anything else
// read its Undo journal still reach Save: a generic part's definition, a numeric field, a refill's marker;
// live pour copper does not (Save reads it). Each case opens the folder again.
async function folder(browser) {
  const page = await boot(browser, "starter");
  try {
    await page.evaluate(async () => {
      const B = await WaffleLazy.need(["WaffleBrowserProject", "WafflePourMarker", "WaffleGenericPartsUI", "WaffleNumericFields"]).then(() => WaffleBrowserProject);
      const model = WaffleParts.example(), id = kind => model.documents.find(d => d.kind === kind).id;
      globalThis.__model = model;
      globalThis.__open = async (kind, from = model) => {
        const stored = WaffleFormat2Model.fromEditor(from, {});
        const files = new Map(stored.files.map(r => [r.path, WaffleFormat2.serialize(r.file)]));
        for (const r of [...stored.models, ...stored.assets]) files.set(r.path, r.bytes);
        if (!await WaffleNavHost.openFiles([{name: stored.manifestPath, folderProject: B.create(stored.manifestPath, files)}])) throw Error("The folder did not open");
        __dirtied = 0;
        await WaffleNavHost.selectDocument(id(kind));
        return WaffleNavHost.doc();
      };
      globalThis.__saved = async () => { await WaffleNavHost.saveAll({download: false});
        return (await WaffleNavHost.folderProject().requireClosure({purpose: "clean-open test", saved: true})).project; };
      await __open("pcb");
    });
    await page.waitForTimeout(300); await frames(page);
    assert.deepEqual(await state(page), {dirty: false, dirtied: 0, starter: false, undo: 0, autosave: 0, folder: false},
      "a folder opens saved, with nothing to undo");
    // Place Generic Part: its definition comes in through derive() and is saved with the part.
    await page.evaluate(async () => { await __open("schematic"); WaffleGenericPartsUI.startPlace(WaffleNavHost, {family: "resistor", package: "0603", value: "10k"}); });
    const box = await page.locator("#canvas").boundingBox();
    const before = await page.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "part").length);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    await page.waitForFunction(n => WaffleNavHost.doc().items.filter(i => i.kind === "part").length > n, before);
    await page.keyboard.press("Escape");
    const placed = await page.evaluate(async () => {
      const part = WaffleNavHost.doc().items.filter(i => i.kind === "part").at(-1), p = await __saved();
      return {part: p.documents.some(d => d.items.some(i => i.id === part.id)), def: p.library.some(d => d.id === part.def)};
    });
    assert.deepEqual(placed, {part: true, def: true}, "Save writes the placed generic part and its definition");
    const numeric = await page.evaluate(async () => {
      const H = WaffleNavHost, S = H.folderProject, board = await __open("pcb"), track = board.items.find(i => i.kind === "track");
      // Live copper (the hint polygon-pour.js hintFor gives) is read by Save itself: no unsaved change.
      H.derive(() => { board.sourcePourSignature = "clean-open-copper"; }, {source: "pours", touched: {doc: board, items: [], fields: ["pcbDrawing", "sourcePourSignature"]}});
      const pours = [H.isDirty(), S().modified(board.id)], width = track.width + .05;
      H.derive(() => { track.width = width; }, {source: "numeric-field", touched: [{doc: board, items: [track]}]});
      const field = [H.isDirty(), S().modified(board.id)], p = await __saved();
      return {pours, field, saved: p.documents.find(d => d.id === board.id).items.find(i => i.id === track.id).width === width};
    });
    assert.deepEqual(numeric, {pours: [false, false], field: [true, true], saved: true}, "live copper stays out of the folder's Save; a numeric field's value goes in");
    const marker = await page.evaluate(async () => {
      const H = WaffleNavHost, board = await __open("pcb");
      H.derive(() => { WafflePourMarker.write(board.pcbDrawing ||= {annotations: {}}, ["clean-open-pour"]); },
        {source: "pours", touched: {doc: board, items: [], fields: ["pcbDrawing"]}, persistDerived: true});
      const dirty = H.isDirty(), p = await __saved();
      return {dirty, saved: WafflePourMarker.read(p.documents.find(d => d.id === board.id).pcbDrawing) ?? null};
    });
    assert.deepEqual(marker, {dirty: true, saved: ["clean-open-pour"]}, "a refill's marker on a clean folder is saved");
    // A track width set by a numeric field: selecting it reads the field. A file without the field's watches
    // index stays saved (the index is no change to save); a value that no longer matches the field is one.
    const numeric2 = async stale => {
      await page.evaluate(async stale => {
        const m = JSON.parse(JSON.stringify(__model)), board = m.documents.find(d => d.kind === "pcb"), track = board.items.find(i => i.kind === "track");
        const r = await WaffleNumericFields.evaluate("=0.3 mm", {unit: "mm", storageUnit: "mm", nanometres: true, target: {scope: "item", documentId: board.id, itemId: track.id, path: ["width"]}}, {project: m});
        track.width = r.value + (stale ? .1 : 0);
        const entry = JSON.parse(JSON.stringify(r.entry));
        if (!stale) delete entry.watches;
        m.numericExpressions = [entry];
        await __open("pcb", m);
        WaffleNavHost.select([track.id], track.id);
      }, stale);
      await page.waitForTimeout(1500); await frames(page);
      return page.evaluate(() => WaffleNavHost.isDirty());
    };
    assert.equal(await numeric2(false), false, "a missing watches index leaves the folder saved");
    assert.equal(await numeric2(true), true, "a stale numeric field value is an unsaved change");
    assert.deepEqual(page.errors, []);
  } finally { await page.close(); }
}

module.exports = async function cleanOpen(browser) {
  await demo(browser);
  await released(browser);
  await starterImport(browser);
  await folder(browser);
  console.log("PASS clean open: demo, clean copy over a released project, import over the Starter and a folder stay saved; derived folder changes are saved; Reopen last project and Close Project");
};

if (require.main === module) (async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ?
    {executablePath: process.env.CHROME} : {channel: "chrome"});
  try { await module.exports(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
