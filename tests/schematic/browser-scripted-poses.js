"use strict";
// Scripts that place objects while a board is shown: a board alone does not load the sheet transform, the first
// script that moves something on the closed sheet does, and a component's layer is a flip that one undo takes back. Then locked objects.
// Run: node tests/schematic/browser-scripted-poses.js (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict"), path = require("node:path");
const {pathToFileURL} = require("node:url");
const G = 2.54;
const DEF = {id: "r", name: "R", prefix: "R", value: "", symbol: {pins: [{number: "1", name: "1", x: -2 * G, y: 0}, {number: "2", name: "2", x: 2 * G, y: 0}], shapes: []},
  footprint: {name: "R", pads: [{number: "1", x: -1, y: 0, w: .8, h: 1, shape: "rect", layer: "Top"}, {number: "2", x: 1.5, y: 0, w: .8, h: 1, shape: "rect", layer: "Top"}], shapes: []}};
const part = (id, x, y) => ({id, kind: "part", def: "r", ref: id.toUpperCase(), value: "", link: id, x: x * G, y: y * G, pinNets: {}});

module.exports = async function scriptedPoses(browser) {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"}), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  try {
    await page.addInitScript(() => {if (top === self) localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.startPage": "never"}}));});
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    await page.evaluate(async ({def, sheet, board}) => {
      const h = WaffleNavHost, p = Waffle.project("Scripts", [def]), [sch, pcb] = ["schematic", "pcb"].map(kind => p.documents.find(d => d.kind === kind));
      sch.grid = 2.54; sch.items = sheet; pcb.items = board;
      pcb.outline = [[0, 0], [60, 0], [60, 40], [0, 40]];
      await h.openProject(p); await h.selectDocument(pcb.id);
      await WaffleLazy.need(["WaffleExtensions", "WafflePCBEdit"]);
    }, {def: DEF, sheet: [part("a", 8, 8), part("b", 16, 8), {id: "w", kind: "wire", points: [[10 * G, 8 * G], [14 * G, 8 * G]]}], board: [{...part("p", 8, 8), angle: 90, layer: "Top"}]});
    const state = () => page.evaluate(() => {const p = WaffleNavHost.project(); return {design: JSON.stringify([p.documents.map(d => d.items), p.library]), steps: WaffleNavHost.undoSteps().history.length, loaded: !!globalThis.WaffleSchPlace};});
    const script = source => page.evaluate(async source => {const r = await WaffleExtensions.runScript(source, {timeoutMs: 9000}); if (!r.ok) throw Error(r.error?.message);}, source);
    const act = async action => {await page.evaluate(action => {WaffleNavHost.act(action);}, action); await page.waitForTimeout(80);};
    const item = id => page.evaluate(id => WaffleNavHost.project().documents.flatMap(d => d.items).find(i => i.id === id), id);

    const start = await state();
    assert.equal(start.loaded, false, "a board alone loads the sheet transform");
    for (const [name, source, done] of [
      ["layer on the board", `return api.transaction("Flip", tx => tx.update("p", {layer: "Bottom"}));`, async () => {
        const p = await item("p"); assert.deepEqual([p.layer, p.angle, p.def === "r"], ["Bottom", 270, false]);
        assert.equal((await state()).loaded, false, "a board edit loads the sheet transform");
      }],
      ["a move on the closed sheet", `return api.transaction("Move", tx => tx.move("a", 0, ${2 * G}));`, async () => {
        assert.deepEqual([(await item("a")).y, (await item("w")).points.map(p => p.map(v => Math.round(v / G)))], [10 * G, [[10, 10], [14, 10], [14, 8]]]);
        assert.equal((await state()).loaded, true);
      }]]) {
      await script(source);
      await done();
      const after = await state();
      assert.equal(after.steps, start.steps + 1, name + ": one undo step");
      await act("undo"); assert.equal((await state()).design, start.design, name + ": undo");
      await act("redo"); assert.equal((await state()).design, after.design, name + ": redo");
      await act("undo");
    }
    // A field edit waiting for the sheet transform must not undo a newer move.
    const stale = await page.evaluate(async grid => {
      const h = WaffleNavHost, place = WaffleSchPlace;
      await h.selectDocument(h.project().documents.find(d => d.kind === "schematic").id);
      const part = h.doc().items.find(i => i.id === "a");
      let pending;
      try {
        globalThis.WaffleSchPlace = undefined;
        pending = h.setField([part], "y", 12 * grid);
      } finally { globalThis.WaffleSchPlace = place; }
      h.setField([part], "y", 10 * grid);
      await pending;
      return [part.y, h.undoSteps().history.length];
    }, G);
    assert.deepEqual(stale, [10 * G, start.steps + 1], "the newer position and its single Undo step survive the late field edit");
    await act("undo"); assert.equal((await state()).design, start.design);
    // Locks: a locked wire follows a typed place, and a locked part keeps a script out, whole.
    const sheet = await page.evaluate(async () => {
      const h = WaffleNavHost, d = h.project().documents.find(d => d.kind === "schematic");
      await h.selectDocument(d.id);
      h.edit(() => {d.items.find(i => i.id === "w").locked = true; d.items.find(i => i.id === "b").locked = true;}, "Lock");
      return d.id;
    });
    let was = await state();
    await page.evaluate(([id, y]) => {const h = WaffleNavHost; h.setField([h.project().documents.find(d => d.id === id).items.find(i => i.id === "a")], "y", y);}, [sheet, 10 * G]);
    assert.deepEqual([(await item("a")).y, (await item("w")).points[0].map(v => Math.round(v / G)), (await state()).steps], [10 * G, [10, 10], was.steps + 1], "a locked wire follows");
    await act("undo"); assert.equal((await state()).design, was.design);
    await page.evaluate(([id, y]) => {const h = WaffleNavHost; h.setField([h.project().documents.find(d => d.id === id).items.find(i => i.id === "b")], "y", y);}, [sheet, 10 * G]);
    assert.deepEqual([(await state()).design, (await state()).steps], [was.design, was.steps], "a typed place moves a locked part");
    await script(`return api.transaction("Move", tx => {tx.update("a", {value: "9k"}); tx.add({kind: "part", def: "r", ref: "Z1", value: "", x: 0, y: 0, pinNets: {}}); tx.move("b", 0, ${2 * G});});`);
    assert.deepEqual([(await state()).design, (await state()).steps], [was.design, was.steps], "a refused script leaves something behind");
    assert.match(await page.evaluate(() => document.querySelector("#status").textContent), /2 objects are locked/);
    assert.deepEqual(errors, []);
    console.log("PASS scripted poses: the sheet transform loads with its first use, and one undo takes back a flip by layer");
  } finally {await page.close();}
};
if (require.main === module) (async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch({channel: "chrome"});
  try {await module.exports(browser);} finally {await browser.close();}
})().catch(error => {console.error(error.message); process.exitCode = 1;});
