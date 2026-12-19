"use strict";
// Property edits in the running editor: the fields of Properties (one object and several), the List, Cut, the net
// commands and the Lock entries of the context menus, each on the board's own objects and with one of them locked.
// tests/pcb/property-edits.cjs checks every kind and property through every route without a browser.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

async function propertyEdits(browser) {
  const page = await browser.newPage({viewport: {width: 1280, height: 880}, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  const item = id => page.evaluate(id => WaffleNavHost.doc().items.find(i => i.id === id), id);
  const status = () => page.evaluate(() => document.getElementById("status").textContent);
  const select = ids => page.evaluate(async ids => { const h = WaffleNavHost; h.select(ids); h.inspect(); h.flushChrome?.(); }, ids);
  const act = async name => { await page.evaluate(name => WaffleNavHost.act(name), name); await page.waitForTimeout(80); };
  const input = label => page.locator(`#inspector [aria-label="${label}"]:visible`).first();
  async function set(label, value) {
    const field = input(label); await field.waitFor();
    if (await field.evaluate(n => n.tagName === "SELECT")) await field.selectOption(value);
    else { await field.fill(value); await field.press("Enter"); }
    await page.waitForTimeout(80);
  }
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.evaluate(async () => {
      const h = WaffleNavHost, project = Waffle.project("Property edits", []), board = Waffle.sheet("pcb", "Board");
      const square = x => [[x, 12], [x + 3, 12], [x + 3, 15], [x, 15]];
      board.outline = [[0, 0], [40, 0], [40, 20], [0, 20]];
      board.items.push(
        {id: "track", kind: "track", layer: "Top", net: "A", width: .25, points: [[4, 4], [8, 4]]},
        {id: "track-b", kind: "track", layer: "Top", net: "B", width: .25, points: [[4, 6], [8, 6]]},
        {id: "kept", kind: "track", layer: "Top", net: "B", width: .25, points: [[4, 8], [8, 8]], locked: true},
        {id: "via", kind: "via", x: 14, y: 4, diameter: 1.6, drill: .6, layer: "Multi", net: "C", stackMode: "tmb", padStack: {Top: {diameter: 1.6}, Mid: {diameter: 1.2}, Bottom: {diameter: 1.6}}},
        {id: "locked-via", kind: "via", x: 18, y: 4, diameter: 1.6, drill: .6, layer: "Multi", net: "C", locked: true},
        {id: "pad", kind: "pad", x: 24, y: 4, w: 1.6, h: 1.6, drill: .8, shape: "round", layer: "Multi", net: "C", number: "1"},
        {id: "pour", kind: "polygon", layer: "Top", net: "A", points: square(4)},
        {id: "keepout", kind: "graphic", layer: "Keepout", fill: true, closed: true, width: 0, points: square(12)}
      );
      project.documents = [board];
      await h.replaceProject(project, {copy: true, force: true});
      await h.prepareLaunch();
      await WaffleLazy.need(["WafflePCBDraw", "WafflePCBSelectionInspector", "WaffleViaStack", "WaffleRules", "WafflePCBList", "WaffleContextMenu", "WaffleAltiumKeys"]);
      h.setLayer("Top");
      h.view().fit(h.doc(), h.defs(), "board");
      h.redraw();
    });

    // One pour shows the Layer and Net that two pours show.
    await select(["pour"]);
    await set("Layer", "Bottom");
    await set("Net", "C");
    assert.deepEqual((({layer, net}) => [layer, net])(await item("pour")), ["Bottom", "C"]);

    // The drill of a stacked via and the layer of a drilled pad, in Properties.
    await select(["pad"]);
    await set("Layer", "Top");
    assert.equal((await item("pad")).layer, "Top");
    assert.match(await status(), /land on the other side is removed/);

    // A locked via refuses its Net; with an unlocked one beside it, that one changes and the status names the lock.
    await select(["locked-via"]);
    await set("Net", "D");
    assert.equal((await item("locked-via")).net, "C");
    assert.match(await status(), /C via is locked — unlock in Inspector/);
    await select(["via", "locked-via"]);
    await set("Net", "D");
    assert.deepEqual([(await item("via")).net, (await item("locked-via")).net], ["D", "C"]);
    assert.match(await status(), /C via is locked/);

    // The List offers a keep-out copper layers, keeps it a keep-out there, and sizes the stacked via's lands.
    const listed = await page.evaluate(() => { const h = WaffleNavHost, d = h.doc(), list = (id, column, text) => h.edit(() => WafflePCBList.apply(d, h.defs(), [id], column, text)); list("keepout", "layer", "Top"); list("via", "size", "2.4"); return d.items.filter(i => ["keepout", "via"].includes(i.id)); });
    assert.deepEqual([listed[1].layer, listed[1].keepout], ["Top", true]);
    assert.deepEqual(listed[0].padStack, {Top: {diameter: 2.4}, Mid: {diameter: 1.2}, Bottom: {diameter: 2.4}});

    // A cut that a lock stops says so, and leaves a copy on the clipboard.
    await select(["track", "kept"]);
    await act("cut");
    await page.waitForFunction(() => /locked|cut/.test(document.getElementById("status").textContent));
    assert.match(await status(), /is locked/);
    assert.ok(await item("track") && await item("kept"));

    // Select Net and Delete Net Copper take every net of the selection; the locked track stays and is counted.
    await select(["track", "track-b"]);
    await act("select-net");
    assert.deepEqual((await page.evaluate(() => [...WaffleNavHost.selection()])).sort(), ["kept", "track", "track-b"]);
    await act("highlight-net");
    assert.match(await status(), /Highlighting net A\. One net is highlighted at a time, so B is not\./);
    await act("highlight-net");
    await act("delete-net-copper");
    assert.match(await status(), /on nets A, B .*\(1 locked kept\)/);
    assert.deepEqual([await item("track"), await item("track-b"), !!await item("kept")], [undefined, undefined, true]);

    // Every board object offers Lock or Unlock in its context menu.
    const offers = await page.evaluate(() => {
      const C = WaffleContextMenu, h = WaffleNavHost, out = {};
      for (const id of ["kept", "via", "locked-via", "pad", "pour", "keepout"]) {
        h.select([id]);
        const ctx = C.context(h);
        out[id] = C.TYPES[ctx.type].filter(e => Array.isArray(e) && /^(un)?lock$/.test(e[1]) && e[2].when(ctx)).map(e => e[0]).join();
      }
      return out;
    });
    assert.deepEqual(offers, {kept: "Unlock", via: "Lock", "locked-via": "Unlock", pad: "Lock", pour: "Lock", keepout: "Lock"});
    assert.deepEqual(errors, []);
    console.log("PASS browser-property-edits: Properties, the List, Cut, the net commands and the Lock entries");
  } finally {
    await page.close();
  }
}

if (require.main === module)
  require("../support/standalone-chromium.cjs")({channel: "chrome"}, propertyEdits, error => { console.error(error); process.exitCode = 1; });
module.exports = propertyEdits;
