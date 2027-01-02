"use strict";
// Place › Component library over libraries that change, load slowly or fail while it is open, and over a document that
// is no longer in front: the choice stays what the person chose, and what cannot be placed is said.
const assert = require("node:assert/strict"), path = require("node:path"), {pathToFileURL} = require("node:url");

module.exports = async function libraryChoice(browser, appURL = pathToFileURL(path.join(__dirname, "../../app/index.html")).href) {
  const page = await browser.newPage({viewport: {width: 1280, height: 800}}), errors = [];
  page.setDefaultTimeout(7000);
  page.on("pageerror", e => errors.push(e.stack));
  const d = page.locator("dialog.cat-dialog[open]"), rows = d.locator(".library-row"), chosen = d.locator(".library-row[aria-selected=true]");
  const search = d.getByRole("searchbox"), status = page.locator("#status");
  const open = async () => { await page.evaluate(() => WaffleNavHost.act("library-catalogue")); await rows.first().waitFor(); };
  const front = kind => page.evaluate(kind => { const h = WaffleNavHost; h.selectDocument(h.documentRefs().find(x => x.kind === kind).id); }, kind);
  const name = locator => locator.locator(".ui-row-title").textContent();
  try {
    await page.goto(appURL);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => globalThis.WaffleNavHost?.doc()?.kind === "pcb");

    // The window's own code is held, so two requests wait for it together: the newer one is answered.
    await page.evaluate(() => {
      const L = WaffleLazy, gate = new Promise(go => { window.arrive = go; }), held = n => String(n) === "WaffleCatalogueUI" && !globalThis.WaffleCatalogueUI;
      globalThis.WaffleLazy = {...L, has: n => !held(n) && L.has(n), need: (n, o) => held(n) ? gate.then(() => L.need(n, o)) : L.need(n, o)};
      const h = WaffleNavHost, {footprint, footprints, footprintName, ...def} = Waffle.clone(WaffleParts.catalogue.find(x => x.id === "std-r"));
      h.selectDocument(h.documentRefs().find(x => x.kind === "schematic").id);
      Object.assign(def, {id: "no-footprint", name: "Symbol only", parameters: {}});
      h.edit(() => {
        h.project().library.push(def);
        const part = Waffle.instantiate(h.project(), def, [200, 200], 0, null);
        part.ref = "R900"; h.doc().items.push(part); window.part = part.id;
      });
      h.select([window.part]);
      h.act("library-catalogue");
    });
    await page.locator("#inspector").getByRole("button", {name: "Place footprint on board"}).click();
    await page.evaluate(() => window.arrive());
    await rows.first().waitFor();
    await search.fill("0603");
    await search.press("Enter");
    await d.waitFor({state: "detached"});
    assert.match(await status.textContent(), /^Click to place R900/, "the footprint choice came last, so the part gets its footprint");
    await page.keyboard.press("Escape");

    // A folder library of 300 parts, whose reads can be held or made to fail.
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleLibrarySourcesUI");
      const S = WaffleLibrarySources, seed = WaffleParts.catalogue.find(x => x.id === "std-r");
      const file = (i, name, mtime) => ["components/part-" + i + ".json", {data: JSON.stringify({...seed, id: "part-" + i, name}), mtime}];
      const store = new Map(Array.from({length: 300}, (_, i) => file(i, "Device " + String(i).padStart(3, "0"), 1)));
      const provider = S.providers.memory(store), read = provider.read.bind(provider), rec = {id: "shelf", kind: "files", name: "Shelf"};
      provider.read = async at => { await window.gate; if (window.broken) throw Error("the drive is gone"); return read(at); };
      window.shelf = {put: (i, name) => store.set(...file(i, name, 2)), drop: i => store.delete("components/part-" + i + ".json"), scan: () => S.scan(rec, {provider})};
      S.addFolder(rec); await window.shelf.scan();
    });
    await front("pcb");
    await open();
    await d.getByRole("treeitem", {name: /^Shelf/}).click();
    await d.getByRole("button", {name: /^Show /}).click();
    await rows.nth(220).click();
    await rows.nth(5).hover();
    await page.evaluate(() => { window.shelf.put(300, "Device 300"); return window.shelf.scan(); });
    await d.getByRole("searchbox", {name: "Search component library"}).and(page.locator("[placeholder='Search 301 parts']")).waitFor();
    assert.deepEqual([await name(chosen), await rows.count(), await page.evaluate(() => document.activeElement.dataset.def)], ["Device 220", 300, "part-220"],
      "a library that changed keeps the rows listed, the chosen part and the focus");
    await page.evaluate(() => { window.shelf.drop(220); return window.shelf.scan(); });
    await page.locator("[placeholder='Search 300 parts']").waitFor();
    assert.deepEqual([await chosen.count(), await d.getByRole("button", {name: "Place", exact: true}).isDisabled()], [0, true], "no other part is chosen for one that went");

    // A picture that could not be drawn is drawn when the library is next read.
    await page.evaluate(() => { window.broken = true; });
    await search.fill("Device 250");
    await d.locator(".cat-pic .ui-dot").waitFor();
    await page.evaluate(() => { window.broken = false; window.shelf.put(0, "Device 000 again"); return window.shelf.scan(); });
    await d.locator(".cat-pic canvas").waitFor();

    // The chosen part is still read when its library is read again: it is placed.
    const library = () => page.evaluate(() => WaffleNavHost.project().library.length), before = await library();
    await page.evaluate(() => { window.gate = new Promise(go => { window.go = go; }); });
    await search.fill("Device 260");
    await search.press("Enter");
    await page.evaluate(async () => { const go = window.go; window.gate = null; window.shelf.put(1, "Device 001 again"); await window.shelf.scan(); go(); });
    await d.waitFor({state: "detached"});
    assert.deepEqual([await page.evaluate(() => WaffleNavHost.tool()), await library()], ["place", before + 1]);
    await page.keyboard.press("Escape");

    // Another document came in front: nothing is placed there, and the window says so.
    await open();
    await page.evaluate(() => { window.gate = new Promise(go => { window.go = go; }); });
    await search.fill("Device 270");
    await search.press("Enter");
    await front("schematic");
    await page.evaluate(() => window.go());
    await d.waitFor({state: "detached"});
    assert.deepEqual([await status.textContent(), await page.evaluate(() => WaffleNavHost.tool()), await library()],
      ["Nothing was placed: another document is in front now.", "select", before + 1]);
    assert.deepEqual(errors, []);
    console.log("PASS Component library: the newer request opens it; a library that changes, fails or loads slowly, and another document in front");
  } finally {
    await page.close();
  }
};
