"use strict";
// What a listener was told is what the editor shows. One listener keeps the shown document, the active layer and the
// unrouted connections from the editor's events alone. After every command that can change them it must agree with the
// editor, and with a split each document stays in its own pane. Then a tool that follows the layer: Place Line.
// Run: node tests/editor/browser-state-follows.cjs (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const PADS = [{number:"1", name:"1", x:0, y:0, w:1, h:1, shape:"rect", layer:"Top"}];
const DEF = {id:"d1", name:"R", category:"R", prefix:"R", value:"1k", footprint:{pads:PADS, shapes:[]}, symbol:{pins:[{number:"1", name:"1", x:0, y:0}], shapes:[{kind:"path", points:[[-2.54, 0], [2.54, 0]]}]}};
const part = (id, x, y, more) => ({id, kind:"part", def:"d1", ref:id.toUpperCase(), value:"1k", x, y, angle:0, ...more});
const ITEMS = {pcb:[part("r1", 10, 10, {layer:"Top", pinNets:{1:"A"}}), part("r2", 40, 30, {layer:"Top", pinNets:{1:"A"}})], schematic:[part("r1", 10, 10), part("r2", 30, 20)]};

module.exports = async browser => {
  const page = await browser.newPage({viewport:{width:1400, height:900}, reducedMotion:"reduce"}), errors = [], failed = [];
  page.on("pageerror", e => errors.push(e.message)); page.setDefaultTimeout(8000);
  const wait = ms => page.waitForTimeout(ms), act = a => page.evaluate(a => WaffleNavHost.act(a), a);
  const show = kind => page.evaluate(kind => { const H = WaffleNavHost; H.selectDocument(H.project().documents.find(d => d.kind === kind).id); H.canvas().focus(); }, kind);
  const key = async k => { await page.evaluate(() => WaffleNavHost.canvas().focus()); await page.keyboard.press(k); };
  const at = p => page.evaluate(p => { const b = WaffleNavHost.canvas().getBoundingClientRect(), s = WaffleNavHost.view().worldToScreen(p); return [b.left + s[0], b.top + s[1]]; }, p);
  const click = async p => { const q = await at(p); await page.mouse.move(...q); await page.mouse.click(...q); await wait(60); };
  const layer = v => page.locator('#layer-tabs [data-layer="' + v + '"]').first().click();
  const nudge = () => page.evaluate(() => { const H = WaffleNavHost, i = H.doc().items[0]; H.edit(() => { i.x += 1; }, undefined, [i]); });
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    await page.evaluate(async ({DEF, ITEMS}) => {
      WafflePref.set("general.startPage", "never"); globalThis.WaffleStartPage?.close?.();
      const p = Waffle.project("Follow"); p.library.push(DEF);
      for (const d of p.documents) { d.items = ITEMS[d.kind] || []; if (d.kind === "pcb") d.outline = [[0, 0], [50, 0], [50, 40], [0, 40]]; }
      await WaffleNavHost.replaceProject(p, {force:true, dirty:false});
      await WaffleLazy.need(["WafflePCBEdit", "WafflePCBDrawUI", "WaffleRouter", "WaffleRouteFeel"]);
      const H = WaffleNavHost, now = globalThis.now = () => ({document:H.currentId(), layer:H.activeLayer(), unrouted:H.showUnrouted()}), told = globalThis.told = now();
      const hear = (event, ...keys) => H.on(event, () => { const is = now(); for (const k of keys) told[k] = is[k]; });
      hear("document", "document", "layer"); hear("replace", "document", "layer"); hear("layer", "layer"); hear("unrouted", "unrouted");
    }, {DEF, ITEMS});
    // after: what must be true of {document kind, layer, unrouted, panes} once the command is done.
    const step = async (name, run, after = {}) => {
      try {
        await run(); await wait(150);
        const {told, now, ...is} = await page.evaluate(() => { const H = WaffleNavHost, kind = id => H.docById(id)?.kind;
          return {told:{...told}, now:now(), kind:H.doc().kind, layer:H.activeLayer(), unrouted:H.showUnrouted(), panes:H.panes().map(p => kind(p.docId) + (p.active ? "*" : "")).join()}; });
        for (const [k, v] of Object.entries(after)) assert.equal(is[k], v, k);
        assert.deepEqual(told, now, "what the listener was told");
      } catch (e) { failed.push(name); console.log("FAIL " + name + ": " + e.message); }
      await page.evaluate(() => Object.assign(told, now()));
    };

    await step("a sheet is chosen", () => show("schematic"), {kind:"schematic"});
    await nudge();
    await step("a board is chosen", () => show("pcb"), {kind:"pcb"});
    await step("undo of a sheet edit from the board", () => key("ControlOrMeta+z"), {kind:"schematic"});
    await step("its redo", () => key("ControlOrMeta+Shift+z"), {kind:"pcb"});
    await step("undo of two documents' steps at once", async () => { await nudge(); await page.evaluate(() => WaffleNavHost.historyGo(-2)); }, {kind:"schematic"});
    await step("another branch of the history", async () => {
      await page.evaluate(() => { const H = WaffleNavHost, i = H.doc().items[1]; H.edit(() => { i.y += 1; }, undefined, [i]); });
      await show("schematic"); await page.evaluate(() => WaffleNavHost.historyGo(0, WaffleUndoStore.branches()[0].trees.find(t => t.current !== WaffleNavHost.currentId())));
    }, {kind:"pcb"});
    await show("schematic"); await nudge();
    await act("split-right"); await wait(300);
    await step("the board's pane is chosen", () => show("pcb"), {panes:"schematic,pcb*"});
    await step("undo of a sheet edit with the sheet beside the board", () => key("ControlOrMeta+z"), {panes:"schematic*,pcb"});
    await step("its redo", () => key("ControlOrMeta+Shift+z"), {panes:"schematic*,pcb"});
    await step("undo of an added document that its pane shows", async () => {
      await page.evaluate(() => { const H = WaffleNavHost, d = {...structuredClone(H.doc()), id:"added", name:"Added", items:[]}; H.edit(() => H.project().documents.push(d), "Add sheet"); H.selectDocument("added"); });
      await key("ControlOrMeta+z");
    });
    await act("split-close");
    await step("an edit that removes the shown document", () => page.evaluate(() => {
      const H = WaffleNavHost, d = {...structuredClone(H.doc()), id:"gone", name:"Gone", items:[]}; H.edit(() => H.project().documents.push(d), "Add sheet"); H.selectDocument("gone");
      H.edit(() => { const all = H.project().documents; all.splice(all.findIndex(d => d.id === "gone"), 1); }, "Delete sheet");
    }));
    await show("pcb");

    await step("the unrouted connections by key", () => key("n"), {unrouted:false});
    await step("and in the Connectivity dialog", async () => { await act("connectivity"); await page.getByRole("checkbox", {name:"Show unrouted connections"}).click(); await page.keyboard.press("Escape"); }, {unrouted:true});

    const line = () => page.evaluate(async () => { WaffleNavHost.act("pcb-line"); await new Promise(r => setTimeout(r, 200)); const n = [...document.querySelectorAll("#inspector select")].find(n => /layer/i.test(n.labels?.[0]?.textContent || n.getAttribute("aria-label") || "")); return n?.value; });
    const pick = async v => { await line(); await page.evaluate(v => { const n = [...document.querySelectorAll("#inspector select")].find(n => /layer/i.test(n.labels?.[0]?.textContent || n.getAttribute("aria-label") || "")); n.value = v; n.dispatchEvent(new Event("change", {bubbles:true})); }, v); await key("Escape"); await key("Escape"); };
    await pick("Silk"); assert.equal(await line(), "Silk", "Place Line has a layer of its own"); await key("Escape"); await key("Escape");
    const route = async () => { await act("route"); await page.waitForFunction(() => WaffleNavHost.tool() === "route"); await click([10, 10]); await page.mouse.move(...await at([20, 10])); await wait(80); };
    await route();
    const other = () => page.keyboard.press("NumpadAdd");
    await step("the layer key while routing", other, {layer:"Bottom"});
    await step("that step of the route taken back", () => page.keyboard.press("Backspace"), {layer:"Top"});
    await step("the layer key again", other, {layer:"Bottom"});
    await key("Escape"); await key("Escape");
    assert.equal(await line(), "Bottom", "Place Line follows the active layer"); await key("Escape"); await key("Escape");
    await step("a layer tab", () => layer("Top"), {layer:"Top"});
    await step("Copper layer in Properties", async () => {
      await layer("Top"); await act("via"); await wait(200);
      await page.locator("#inspector").getByLabel("Copper layer").first().selectOption("Bottom");
    }, {layer:"Bottom"});
    await key("Escape");
    await step("a saved view", async () => { await page.evaluate(() => { const H = WaffleNavHost, v = H.captureViewState(); v.layers.active = "Top"; v.selection = []; H.applyViewState({...v, camera:{...v.camera, referenceScale:v.camera.referenceScale ?? 1}}); }); }, {layer:"Top"});
    await step("a tool that needs copper, on another layer", async () => { await layer("Silk"); await act("route"); });
    assert.deepEqual([...failed, ...errors.map(e => "page error: " + e)], []);
    console.log("PASS state follows: what the events say is what the editor shows, after undo, in a split and while routing");
  } finally { await page.close(); }
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(() => ({headless:true, channel:"chrome"}), module.exports, e => { console.error(e); process.exit(1); });
}
