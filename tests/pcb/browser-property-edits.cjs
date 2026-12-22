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
        {id: "note", kind: "label", x: 30, y: 10, text: "REV A", size: 1, layer: "Keepout"},
        {id: "keepout", kind: "graphic", layer: "Keepout", fill: true, closed: true, width: 0, points: square(12)}
      );
      project.documents = [board];
      await h.replaceProject(project, {copy: true, force: true});
      await h.prepareLaunch();
      await WaffleLazy.need(["WafflePCBDrawUI", "WafflePCBSelectionInspector", "WaffleViaStack", "WaffleRules", "WafflePCBList", "WaffleContextMenu", "WaffleAltiumKeys", "WafflePCBText", "WafflePCBTextInspector"]);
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
    // A hole that does not fit is refused with the reason, not cut down to fit.
    await set("Hole (mm)", "3");
    assert.equal((await item("pad")).drill, .8);
    assert.match(await status(), /hole must fit inside the pad/);

    // Text taken off the Keep-Out Layer is ordinary text on its new layer.
    await select(["note"]);
    await set("Layer", "Top");
    assert.deepEqual((({layer, keepout}) => [layer, keepout])(await item("note")), ["Top", undefined]);

    // A locked via refuses its Net; with an unlocked one beside it, that one changes and the status names the lock.
    await select(["locked-via"]);
    await set("Net", "D");
    assert.equal((await item("locked-via")).net, "C");
    assert.match(await status(), /C via is locked — unlock in Inspector/);
    await select(["via", "locked-via"]);
    await set("Net", "D");
    assert.deepEqual([(await item("via")).net, (await item("locked-via")).net], ["D", "C"]);
    assert.equal(await status(), "1 object changed (1 locked kept)");

    // The List offers a keep-out copper layers, keeps it a keep-out there, and sizes the stacked via's lands.
    const listed = await page.evaluate(() => { const h = WaffleNavHost, d = h.doc(), list = (id, column, text) => h.edit(() => WafflePCBList.apply(d, h.defs(), [id], column, text)); list("keepout", "layer", "Top"); list("via", "size", "2.4"); return d.items.filter(i => ["keepout", "via"].includes(i.id)); });
    assert.deepEqual([listed[1].layer, listed[1].keepout], ["Top", true]);
    assert.deepEqual(listed[0].padStack, {Top: {diameter: 2.4}, Mid: {diameter: 1.2}, Bottom: {diameter: 2.4}});

    // The List's own "New value" box refuses a layer the board does not have, and says so.
    await select(["track"]);
    await page.evaluate(() => WafflePCBList.open({scope: "selection"}));
    await page.locator('.pl-panel [aria-label="Field to set"]').selectOption("layer");
    await page.locator('.pl-panel [aria-label="New value"]').fill("Inner 9");
    await page.locator(".pl-apply").click();
    assert.match(await status(), /The board has no layer “Inner 9”/);
    assert.equal((await item("track")).layer, "Top");
    await page.evaluate(() => WafflePCBList.toggle(false));

    // A cut that a lock stops says so, and leaves the clipboard as it was.
    await select(["pad"]);
    await act("copy");
    await page.waitForFunction(() => WaffleNavHost.clipboard()?.items.length === 1);
    await select(["kept"]);
    await act("cut");
    await page.waitForFunction(() => /locked|cut/.test(document.getElementById("status").textContent));
    assert.match(await status(), /is locked/);
    assert.ok(await item("track") && await item("kept"));
    assert.deepEqual(await page.evaluate(() => WaffleNavHost.clipboard().items.map(i => i.id)), ["pad"]);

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

// A grouped change is one change: one undo step, one announcement, at most one refill of the pours and one DRC pass
// after it, and one undo brings everything back.
async function oneChange(browser) {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"}), errors = [];
  page.setDefaultTimeout(6000);
  page.on("pageerror", err => errors.push(err.message));
  await page.addInitScript(() => {
    localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.efficiency": "never", "general.startPage": "never"}}));
    // Every client of the checks' scheduler (the DRC and the pours among them) is counted where it starts a run.
    const told = globalThis.__told = {runs: [], changes: []};
    let checks;
    Object.defineProperty(globalThis, "WaffleChecks", {configurable: true, get: () => checks, set(real) {
      const client = def => real.scheduler.client({...def, start(...a) { told.runs.push(def.id); return def.start.apply(this, a); }});
      checks = Object.create(real, {scheduler: {value: Object.create(real.scheduler, {client: {value: client}})}});
    }});
  });
  const act = name => page.evaluate(name => { WaffleNavHost.act(name); }, name);
  const fill = async (label, value) => { const f = page.locator(`#inspector [aria-label="${label}"]:visible`).first(); await f.fill(value); await f.press("Enter"); };
  const list = async (column, value) => {
    await page.evaluate(() => WafflePCBList.open({scope: "selection"}));
    await page.locator('.pl-panel [aria-label="Field to set"]').selectOption(column);
    await page.locator('.pl-panel [aria-label="New value"]').fill(value);
    await page.locator(".pl-apply").click();
    await page.evaluate(() => WafflePCBList.toggle(false));
  };
  const menu = label => page.evaluate(label => {
    const h = WaffleNavHost, C = WaffleContextMenu, ctx = C.context(h);
    h.act(C.TYPES[ctx.type].find(e => Array.isArray(e) && e[0] === label && e[2].when(ctx))[1]);
  }, label);
  const PARTS = ["R1", "R2", "R3"], VIAS = ["v1", "v2"], MIXED = ["R1", "R2", "t1", "v1"];
  // What is selected and what is done to it.
  const EDITS = {
    "Properties: diameter of two vias": [VIAS, () => fill("Diameter", "1.1")],
    "Properties: drill of two vias": [VIAS, () => fill("Drill", "0.3")],
    "Properties: width of two tracks": [["t1", "t2"], () => fill("Width", "0.4")],
    "Properties: comment of three parts": [PARTS, () => fill("Comment", "3k")],
    "Properties: side of one part": [["R1"], () => page.locator('#inspector button[value="Bottom"]:visible').first().click()],
    "Properties: side of three parts": [PARTS, () => page.locator('#inspector select[aria-label="Side"]:visible').first().selectOption("Bottom")],
    "Properties: rotation of one part": [["R1"], () => fill("Rotation (°)", "33.3")],
    "Properties: rotation of three parts": [PARTS, () => fill("Rotation (°)", "33.3")],
    "Properties: X of one part": [["R1"], () => fill("X (mm)", "13")],
    "List: net of two vias": [VIAS, () => list("net", "D")],
    "List: width of two tracks": [["t1", "t2"], () => list("width", "0.4")],
    "List: X of three parts": [PARTS, () => list("x", "30")],
    "Find and Replace: all": [[], async () => {
      await act("find-replace");
      await page.locator(".fr-find").first().fill("1k"); await page.locator(".fr-replace").first().fill("2k2");
      const all = page.locator("button", {hasText: /^Replace all$/}).first();
      await page.waitForFunction(() => [...document.querySelectorAll("button")].some(b => b.textContent === "Replace all" && !b.disabled));
      await all.click(); await page.waitForFunction(() => WaffleNavHost.doc().items.some(i => i.value === "2k2")); await page.keyboard.press("Escape");
    }],
    "Delete Net Copper: two nets": [["t1", "t2"], () => act("delete-net-copper")],
    "Delete": [MIXED, () => act("delete")],
    "Cut": [MIXED, () => act("cut")],
    "context menu: Lock on three parts": [PARTS, () => menu("Lock")],
    "context menu: Lock on a mixed selection": [MIXED, () => menu("Lock")]
  };
  const failures = [];
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    await page.evaluate(async () => {
      await WaffleLazy.need(["WafflePolygonPour", "WafflePCBDrawUI", "WafflePCBEdit", "WafflePCBSelectionInspector", "WaffleDRCView", "WaffleRules", "WafflePCBList", "WaffleAltiumKeys", "WaffleContextMenu", "WaffleFindReplace", "WaffleViaStack"]);
      WaffleNavHost.on("change", detail => { __told.changes.push(detail?.source || "edit"); });
      const h = WaffleNavHost, R = WaffleParts.catalogue.find(d => d.id === "std-r"), p = Waffle.project("One change", [R]), d = p.documents.find(x => x.kind === "pcb");
      const part = (ref, x, y, a, b) => ({id: ref, kind: "part", def: R.id, ref, value: "1k", x, y, pinNets: {1: a, 2: b}});
      d.outline = [[0, 0], [60, 0], [60, 40], [0, 40]];
      d.items = [part("R1", 12, 12, "A", "B"), part("R2", 20, 14, "B", "C"), part("R3", 32, 12, "C", "D"),
        {id: "t1", kind: "track", layer: "Top", points: [[14, 20], [19, 20]], width: .3, net: "B"}, {id: "t2", kind: "track", layer: "Top", points: [[30, 20], [36, 20]], width: .3, net: "C"},
        {id: "v1", kind: "via", x: 40, y: 25, diameter: .8, drill: .4, layer: "Multi", net: "A"}, {id: "v2", kind: "via", x: 46, y: 25, diameter: .8, drill: .4, layer: "Multi", net: "B"},
        {id: "pour", kind: "polygon", layer: "Top", net: "GND", points: [[2, 2], [58, 2], [58, 38], [2, 38]], clearance: .2}];
      globalThis.__board = p;
    });
    const quiet = async () => { for (let last = "", same = 0, k = 0; k < 100 && same < 6; k++) { await page.waitForTimeout(80); const now = await page.evaluate(() => JSON.stringify([__told, WaffleChecks.scheduler.running()])); same = now === last ? same + 1 : 0; last = now; } };
    const board = () => page.evaluate(() => JSON.stringify(WaffleNavHost.doc().items));
    const depth = () => page.evaluate(() => WaffleNavHost.undoSteps().history.length);
    const reset = () => page.evaluate(() => { __told.runs = []; __told.changes = []; });
    for (const [name, [ids, run]] of Object.entries(EDITS)) {
      await page.evaluate(async () => {
        const h = WaffleNavHost, p = structuredClone(__board); await h.openProject(p); await h.selectDocument(p.documents.find(d => d.kind === "pcb").id);
      });
      await act("repour"); await quiet();
      await page.evaluate(ids => { const h = WaffleNavHost; h.select(ids); h.inspect(); h.flushChrome?.(); }, ids); await quiet();
      const before = await board(), steps = await depth();
      await reset(); await run(); await quiet();
      const told = await page.evaluate(() => structuredClone(__told)), after = await board(), added = await depth() - steps;
      await act("undo"); await quiet();
      const count = (list, what) => list.filter(x => x === what).length, refills = count(told.changes, "pours"), edits = told.changes.length - refills, checks = count(told.runs, "drc");
      const wrong = [after === before && "nothing changed", added !== 1 && added + " undo steps", edits !== 1 && edits + " announcements", refills > 1 && refills + " refills",
        checks > 1 + refills && checks + " DRC passes", await board() !== before && "undo does not restore the board"].filter(Boolean);
      if (wrong.length) failures.push(name + ": " + wrong.join(", ") + " " + JSON.stringify(told));
    }
    assert.deepEqual(failures, []); assert.deepEqual(errors, []);
    console.log("PASS one change: each grouped edit is one undo step, one announcement and at most one refill");
  } finally {
    await page.close();
  }
}

async function all(browser) { await propertyEdits(browser); await oneChange(browser); }
if (require.main === module)
  require("../support/standalone-chromium.cjs")({channel: "chrome"}, all, error => { console.error(error); process.exitCode = 1; });
module.exports = all;
