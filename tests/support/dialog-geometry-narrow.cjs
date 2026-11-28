"use strict";

const assert = require("node:assert/strict");

// Popovers and pickers the app places from an anchor or the pointer, opened in a 390 by 844 window. The
// shared viewport measurement then fails any of them that a narrow window pushes past an edge.
const narrow = {width:390, height:844};

function cases(page) {
  const dialog = name => page.getByRole("dialog", {name, exact:typeof name === "string"});
  const action = id => page.evaluate(async id => {
    const host = AtriumNavHost, dependencies = AtriumLazy.forAction(id, host.doc()?.kind);
    if (dependencies) await AtriumLazy.need(dependencies);
    host.act(id);
  }, id);
  const board = async () => {
    await page.setViewportSize(narrow);
    await page.evaluate(async () => {
      const host = AtriumNavHost, ref = host.documentRefs().find(doc => doc.kind === "pcb");
      await host.selectDocument(ref.id);
      host.select([]);
    });
  };
  const canvas = () => page.evaluate(() => {
    const box = AtriumNavHost.canvas().getBoundingClientRect();
    return {left:box.left, top:box.top, right:box.right, bottom:box.bottom};
  });
  // A comparison of the working board with an earlier copy that moved a track and renamed a part.
  const comparison = async () => {
    await board();
    await page.evaluate(async () => {
      const view = await AtriumLazy.need("AtriumDiffView"), host = AtriumNavHost;
      if (view.session()) return;
      const before = structuredClone(host.project()), sheet = host.doc(), schematic = before.documents.find(doc => doc.kind === "schematic");
      before.documents.find(doc => doc.id === sheet.id).items.find(item => item.kind === "track").points.at(-1)[0] += 2;
      // A sheet with its parts but no drawn wiring compares on pin nets, which the comparison warns about.
      schematic.items = schematic.items.filter(item => item.kind === "part");
      schematic.items[0].ref = "R99";
      await view.start({project:before, label:"Before"}, {project:host.project(), label:"Working design", working:true}, {doc:sheet.id});
    });
  };
  const closeComparison = () => page.evaluate(() => globalThis.AtriumDiffView?.close());
  // At this width the comparison's Export… button covers its summary chips, so these open from the keyboard.
  const chip = async name => {
    await comparison();
    await page.getByRole("button", {name, exact:true}).focus();
    await page.keyboard.press("Enter");
  };
  const clipboard = corner => async () => {
    await board();
    const box = await canvas();
    if (corner) await page.mouse.move(corner === "end" ? box.right - 6 : box.left + 4, corner === "end" ? box.bottom - 6 : box.top + 4);
    await action("clipboard-picker");
    await dialog("Clipboard history").waitFor();
  };
  return [
    {name:"Narrow Clipboard history at the canvas centre", open:clipboard(null)},
    {name:"Narrow Clipboard history at the pointer near the canvas end", open:clipboard("end")},
    {name:"Narrow Clipboard history at the pointer near the canvas start", open:clipboard("start")},
    {name:"Narrow PCB snap options", async open() {
      await board();
      await action("snap-options");
      await dialog("Snap options").waitFor();
    }},
    {name:"Narrow Library parameter filters", async open() {
      await page.setViewportSize(narrow);
      await page.evaluate(async () => {
        const host = AtriumNavHost, ref = host.documentRefs().find(doc => doc.kind === "schematic");
        await host.selectDocument(ref.id);
      });
      const panel = page.locator(".panel-library:visible");
      if (!await panel.isVisible()) await action("library-panel");
      await panel.getByRole("button", {name:"Filters", exact:true}).click();
      await dialog("Parameter filters").locator("input,button").first().waitFor();
    }},
    {name:"Narrow comparison routing delta", async open() {
      await comparison();
      await page.getByRole("button", {name:"Per-net routing delta: length and vias", exact:true}).click();
      await dialog("Routing delta").waitFor();
    }, finish:closeComparison},
    {name:"Narrow comparison component matches", async open() {
      await chip("Component matches");
      await dialog("Component matches").locator("table").waitFor();
    }, finish:closeComparison},
    {name:"Narrow comparison warnings", async open() {
      await chip("Comparison warnings");
      await dialog("Comparison warnings").locator("li").first().waitFor();
    }, finish:closeComparison},
    {name:"Narrow comparison DRC delta", async open() {
      await chip("Design rule check delta: new and fixed violations");
      // The check runs on both revisions when the chip opens; the popover fills in when it finishes.
      await dialog("DRC delta").locator("h4").first().waitFor({timeout:30000});
    }, finish:closeComparison},
    {name:"Narrow comparison export menu", async open() {
      await comparison();
      await page.getByRole("button", {name:"Export the comparison as a PDF or HTML review report", exact:true}).click();
      await dialog("Export review report").waitFor();
    }, async finish() {
      // The document menu is a menu, not a dialog surface, so it is measured here: opened at the window's
      // bottom-right corner, it stays 4 px inside.
      const box = await page.evaluate(({width, height}) => {
        const menu = AtriumDiffView.docMenu(width - 1, height - 1, AtriumNavHost.doc().id), r = menu.getBoundingClientRect();
        const box = {left:r.left, top:r.top, right:r.right, bottom:r.bottom};
        menu.remove();
        return box;
      }, narrow);
      assert.ok(box.left >= 4 && box.top >= 4 && box.right <= narrow.width - 4 && box.bottom <= narrow.height - 4,
        `The comparison document menu stays inside the window (${JSON.stringify(box)}).`);
      await closeComparison();
    }},
  ];
}

module.exports = {cases};
