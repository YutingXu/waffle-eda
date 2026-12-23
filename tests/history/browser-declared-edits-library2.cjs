"use strict";
// Edits that write library definitions as a side effect, each run with strict journal verification, then
// undone and redone (tests/support/declared-edits.cjs), and each naming the definitions it changes rather
// than the library as a whole: the mirrored footprint a flip makes (the Flip command, Side in Properties for
// one part and for a selection, a flip during a drag, a placement on the bottom side), the mirror a footprint
// edit regenerates, stale mirrors refreshed before an output, a footprint saved while a part uses its mirror,
// placed parts moved off an older copy, one bottom-side designator updated from its library, a footprint
// attached to a symbol, the next footprint size, a layout block that brings its footprint and a layer stack
// change that renames a layer a footprint draws on.
const assert = require("node:assert/strict");
const declared = require("../support/declared-edits.cjs"), {open} = declared;
// A failure inside a step names the step.
const step = (page, label, run, options) => declared.step(page, label, run, options).catch(e => { if (!String(e.message).startsWith(label)) e.message = label + ": " + e.message; throw e; });

const screen = (page, p) => page.evaluate(p => { const h = WaffleNavHost, r = h.canvas().getBoundingClientRect(), a = h.view().worldToScreen(p); return [r.left + a[0], r.top + a[1]]; }, p);
async function click(page, p) { const [x, y] = await screen(page, p); await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.up(); }
const act = (page, a) => page.evaluate(a => WaffleNavHost.act(a), a);
const select = (page, ids) => page.evaluate(ids => { const h = WaffleNavHost; h.select(ids); h.flushChrome?.(); }, ids);
const library = page => page.evaluate(() => WaffleNavHost.project().library.length);
const top = page => page.locator("dialog[open]").last();

// The helper's board with parts on definitions of their own, so that each flip below makes a new mirrored
// definition; a definition with copper drawn on Top; an older copy of the resistor placed on the sheet; a
// symbol without a footprint; a component linked to a library source, placed twice on the board (one on the
// bottom side); and a stored layout block whose footprint the project does not have.
async function setup() {
  await WaffleLazy.need(["WaffleLibrary", "WaffleSwap", "WaffleBlocks", "WafflePCBSelectionInspector"]);
  const h = WaffleNavHost, p = h.project(), s = p.documents.find(d => d.id === "sheet"), b = p.documents.find(d => d.id === "board");
  const clone = x => JSON.parse(JSON.stringify(x)), r = p.library.find(d => d.id === "std-r");
  const own = (id, name, extra = {}) => { const d = {...clone(r), id, name, ...extra}; p.library.push(d); return d; };
  for (const [id, x, y] of [["f1", 4, 4], ["f2", 4, 26], ["f3", 34, 4], ["f4", 34, 12], ["f5", 18, 4]]) {
    own("def-" + id, "Flip " + id);
    b.items.push({id, kind: "part", ref: "F" + id.slice(1), def: "def-" + id, value: "1k", x, y, angle: 0, pinNets: {}});
  }
  own("def-place", "Placed below");
  const copper = own("def-cu", "Copper drawn");
  copper.footprint.shapes = [...(copper.footprint.shapes || []), {kind: "path", points: [[-0.5, 0.6], [0.5, 0.6]], layer: "Top", width: 0.2, closed: false}];
  b.items.push({id: "cu1", kind: "part", ref: "CU1", def: "def-cu", value: "1k", x: 18, y: 26, angle: 0, pinNets: {}},
    {id: "bc1", kind: "part", ref: "C1", def: "std-c", value: "100n", x: 34, y: 22, angle: 0, pinNets: {}});
  own("r-old", "Resistor (older copy)");
  s.items.push({id: "RO1", kind: "part", ref: "R9", def: "r-old", value: "10k", x: 60, y: 0, angle: 0, pinNets: {}});
  const symbolOnly = own("sym-only", "Symbol only"); delete symbolOnly.footprint;
  s.items.push({id: "SY1", kind: "part", ref: "R8", def: "sym-only", value: "1k", x: 60, y: 20, angle: 0, pinNets: {}});
  const linked = own("upd-c", "Linked resistor", {libraryRef: {library: "lib-up", id: "src-up", name: "Shared", rev: 1}});
  void linked;
  b.items.push({id: "bu1", kind: "part", ref: "CB1", def: "upd-c", value: "1k", x: 10, y: 18, angle: 0, pinNets: {}},
    {id: "bu2", kind: "part", ref: "CB2", def: "upd-c", value: "1k", x: 26, y: 8, angle: 0, pinNets: {}});
  WaffleUndoStore.record(p);   // this setup makes no edits: what it wrote goes in before flip() declares its own change
  WaffleBoardEdit.flip(b, p, ["bu2"]);
  const block = WaffleBlocks.capture(b, new Map(p.library.map(d => [d.id, d])), [6, 6], [14, 14], "Corner");
  block.library[0].footprint.name = "R_0603_block"; block.id = "block-1";
  p.layoutBlocks = [block];
  await h.replaceProject(p, {force: true, dirty: false});
  h.selectDocument("board"); h.setTool("select"); h.view().fit(b, h.defs()); h.redraw();
  WaffleUndoStore.record(p); WaffleUndoStore.prime();
}

async function flips(page) {
  await select(page, ["f1"]);
  let n = await library(page);
  await step(page, "flip a part", () => act(page, "flip-side"));
  assert.equal(await library(page), n + 1, "the flip made a mirrored definition");
  await step(page, "flip it back", () => act(page, "flip-side"));
  await select(page, ["f2"]);
  n = await library(page);
  await step(page, "side from Properties", () => page.locator("#inspector [role=group][aria-label=Side]").getByRole("button", {name: "Bottom", exact: true}).click());
  assert.equal(await library(page), n + 1, "Side made a mirrored definition");
  await select(page, ["f3", "f4"]);
  n = await library(page);
  await step(page, "side of a selection", () => page.evaluate(() => {
    const row = [...document.querySelectorAll("#inspector label.ui-prop-row")].find(l => l.firstElementChild?.textContent === "Side");
    const s = row?.querySelector("select") || (() => { throw Error("No Side row for the selection."); })();
    s.value = "Bottom"; s.dispatchEvent(new Event("change", {bubbles: true}));
  }));
  assert.equal(await library(page), n + 2, "each part's definition got a mirror");
  // A flip during a drag: the drag commits it as one step with the move.
  await select(page, []);
  n = await library(page);
  await step(page, "flip during a drag", async () => {
    const [x, y] = await screen(page, [18, 4]);
    await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + 12, y + 6, {steps: 4});
    await page.keyboard.press("l");
    await page.mouse.move(x + 24, y + 12, {steps: 4}); await page.mouse.up();
  });
  assert.equal(await library(page), n + 1, "the flip during the drag made a mirrored definition");
  // Place component on the bottom side: L flips the ghost, the click places the part and makes its mirror.
  n = await library(page);
  await page.evaluate(() => { const h = WaffleNavHost; h.placeDef(h.project().library.find(d => d.id === "def-place"), "pcb"); });
  const [x, y] = await screen(page, [30, 26]);
  await page.mouse.move(x, y);
  await page.keyboard.press("l");
  await step(page, "place a part on the bottom side", () => click(page, [30, 26]));
  assert.equal(await library(page), n + 1, "the placement made a mirrored definition");
  await page.keyboard.press("Escape"); await act(page, "select");
}

async function mirrors(page) {
  // An edit of a footprint that has a mirror: settling after the edit regenerates the mirror.
  await step(page, "a footprint edit regenerates its mirror", () => page.evaluate(() => {
    const h = WaffleNavHost, def = h.project().library.find(d => d.id === "def-f1");
    h.edit(() => { def.footprint.pads[0].w += 0.05; }, "Pad", [{library: [def]}]);
  }));
  // The original changed outside an edit: Bill of Materials refreshes the stale mirror first.
  await page.evaluate(() => { const p = WaffleNavHost.project(); p.library.find(d => d.id === "def-f2").footprint.pads[0].h += 0.05; WaffleUndoStore.record(p); });
  await step(page, "stale mirrors refreshed before an output", async () => { await act(page, "bom"); await page.waitForTimeout(200); });
  await page.keyboard.press("Escape");
  await page.evaluate(() => { for (const d of document.querySelectorAll("dialog[open]")) d.close(); });
  // Saving a footprint (the footprint editor's Save) regenerates the mirror its bottom-side parts use.
  await step(page, "save a footprint used on the bottom side", () => page.evaluate(() => {
    const h = WaffleNavHost, def = JSON.parse(JSON.stringify(h.project().library.find(d => d.id === "def-f3")));
    def.footprint.pads[1].w += 0.1;
    if (!WaffleLibraryPanelUI.commitDef({currentProject: () => h.project(), edit: h.edit, info: h.info}, def)) throw Error("The definition was not saved.");
  }));
}

async function updates(page) {
  // Placed parts of an older copy move to the definition, and the copy that nothing uses any more goes.
  await step(page, "update placed parts from an older copy", () => page.evaluate(() => {
    const h = WaffleNavHost, p = h.project(), def = p.library.find(d => d.id === "std-r"), touched = [];
    h.edit(() => WaffleLibrary.updateParts(p, def, {sources: ["r-old"], removeSources: true, touched}), "Update placed parts", () => touched);
    if (p.library.some(d => d.id === "r-old")) throw Error("The older copy was kept.");
  }));
  // One designator, on the bottom side, takes the library's copy as a new definition with its own mirror.
  await step(page, "update a bottom-side designator from its library", () => page.evaluate(() => {
    const h = WaffleNavHost, p = h.project(), def = p.library.find(d => d.id === "upd-c"), touched = [];
    const src = {...JSON.parse(JSON.stringify(def)), id: "src-up", rev: 2, value: "2k2"};
    delete src.libraryRef;
    src.footprint.pads[0].w += 0.1;
    const lib = {id: "lib-up", name: "Shared", defs: [src]};
    h.edit(() => WaffleLibraryDiff.applyUpdate(p, def, lib, src, ["CB2"], touched), "Update from library", () => touched);
  }));
  // A symbol without a footprint takes the resistor's.
  await step(page, "attach a footprint to a symbol", async () => {
    await page.evaluate(() => { const h = WaffleNavHost; WaffleLibraryFamiliesUI.attach({currentProject: h.project, edit: h.edit, info: h.info}, h.project().library.find(d => d.id === "sym-only")); });
    await top(page).getByRole("listbox", {name: "Footprints"}).locator('[data-key="std-r"]').click();
    await top(page).getByRole("button", {name: "Attach footprint"}).click();
  });
  // The next size of a chip footprint is a definition the swap makes.
  await page.evaluate(() => WaffleNavHost.selectDocument("board"));
  await select(page, ["bc1"]);
  const n = await library(page);
  await step(page, "swap to the next footprint size", () => act(page, "swap-variant"));
  assert.equal(await library(page), n + 1, "the next size is a new definition");
}

async function blocks(page) {
  await select(page, []);
  const n = await library(page);
  await step(page, "place a layout block with its footprint", async () => {
    await act(page, "blocks");
    // Place is a row action: it shows on hover, selection and focus (as a tab's × does, tests/support/window-panels.cjs).
    const row = top(page).locator(".ui-row").first();
    await row.hover();
    await row.getByRole("button", {name: "Place", exact: true}).click();
    await top(page).getByRole("button", {name: "Choose position"}).click();
    await click(page, [2, 20]);
  });
  assert.equal(await library(page), n + 1, "the block brought its footprint");
}

// Swapping Top and Bottom in the layer stack renames the layer of copper a footprint draws.
async function stackup(page) {
  await page.evaluate(() => WaffleNavHost.selectDocument("board"));
  const dialog = page.locator("dialog.stk-dialog[open]");
  await act(page, "stackup");
  const down = dialog.getByRole("button", {name: "Move the selected layer down"});
  await down.click(); await down.click();
  await dialog.locator("tbody tr", {hasText: "Dielectric 1"}).click();
  await down.click();
  const moved = await step(page, "swap the copper layers under a footprint", () => dialog.getByRole("button", {name: "Save stackup"}).click());
  const layer = j => JSON.parse(j).library.find(d => d.id === "def-cu").footprint.shapes.at(-1).layer;
  assert.notEqual(layer(moved.after.json), layer(moved.before.json), "the footprint's copper changed layer");
}

async function test(browser) {
  const page = await open(browser, {setup});
  try {
    await flips(page);
    await mirrors(page);
    await updates(page);
    await blocks(page);
    await stackup(page);
    assert.equal(await page.evaluate(async () => {
      const h = WaffleNavHost, source = h.doc();
      let placed = false;
      const dlg = await WaffleBlocks.open({...WaffleProjectSession.command(h), placePlan() { placed = true; }});
      const button = (d, name) => [...d.querySelectorAll("button")].find(b => b.textContent.trim() === name);
      button(dlg, "Place").click();
      const choose = button(document.querySelector("dialog.blocks-dialog[open]"), "Choose position");
      await h.openProject(Waffle.clone(h.project()), {dirty:false, forceNewSlot:true});
      await h.selectDocument(source.id);
      if (h.doc() === source) throw Error("Expected a copy");
      choose.click();
      return placed;
    }), false, "a block placement cannot start from another project's dialog");
  } finally { await page.close(); }
}
module.exports = test;
if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})})
    .then(async browser => { try { await test(browser); console.log("ok - declared library edits, part 2"); } finally { await browser.close(); } })
    .catch(e => { console.error(e); process.exit(1); });
}
