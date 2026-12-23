"use strict";
const assert = require("node:assert/strict"), path = require("node:path");
const {pathToFileURL} = require("node:url");
const {openDocument} = require("../support/open-document.cjs");

module.exports = async function terminalDrag(browser) {
  const page = await browser.newPage({viewport: {width: 1280, height: 880}}), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    const choose = page.waitForEvent("filechooser");
    await page.locator('dialog.sp-dialog[open] [data-start-action="import"]').click();
    await (await choose).setFiles(path.join(__dirname, "../fixtures/altium/terminal-drag/Terminal drag.SchDoc"));
    // The import shows only its report: the sheet opens from the Projects panel.
    await page.locator(".import-report").waitFor();
    await openDocument(page, {kind: "schematic"});
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleUndoStore", "WaffleWireEdit", "WaffleSchPlace"]);
      const h = WaffleNavHost, p = h.doc().items.find(i => i.ref === "R1");
      h.zoomTo([p.x - 16, p.y - 16, p.x + 20, p.y + 17], {margin: .02});
      globalThis.ATRIUM_UNDO_VERIFY = true;
    });
    await page.waitForFunction(() => {
      if (globalThis.WaffleMotion?.active()) return false;
      const h = WaffleNavHost, p = h.doc().items.find(i => i.ref === "R1");
      const box = h.canvas().getBoundingClientRect(), [x, y] = h.view().worldToScreen([p.x,p.y]);
      return h.view().scale() > 12 && document.elementFromPoint(x + box.left, y + box.top) === h.canvas();
    });
    const state = () => page.evaluate(() => {
      const h = WaffleNavHost, doc = h.doc(), defs = h.defs(), p = doc.items.find(i => i.ref === "R1");
      const graph = Waffle.connectivity(doc, defs), pins = Waffle.pins(p, defs.get(p.def), "schematic");
      return {part: [p.x, p.y, p.angle], nets: pins.map(pin => graph.byPin.get(p.id + "/" + pin.number) ?? null),
        dots: doc.items.filter(i => i.kind === "junction").map(i => [i.x, i.y]),
        wires: doc.items.filter(i => i.kind === "wire").map(i => i.points), content: JSON.stringify(doc.items)};
    });
    const body = () => page.evaluate(() => {
      const h = WaffleNavHost, p = h.doc().items.find(i => i.ref === "R1"), r = h.canvas().getBoundingClientRect();
      const point = [p.x, p.y + .95];
      const [x, y] = h.view().worldToScreen(point);
      return {hit: h.hitAt(point)?.ref, x: r.left + x, y: r.top + y, step: h.doc().grid * h.view().scale()};
    });
    async function drag(dx, dy, {cancel = false, returnWithin = false} = {}) {
      const {x, y, step, hit} = await body();
      assert.equal(hit, "R1", "the pointer presses the component body");
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + dx * step, y + dy * step, {steps: 8});
      const preview = await state();
      if (returnWithin) await page.mouse.move(x, y, {steps: 8});
      if (cancel) await page.keyboard.press("Escape");
      await page.mouse.up();
      return {preview, after: await state()};
    }
    const initial = await state(), nets = ["LEAF", "BRANCH"];
    assert.deepEqual(initial.nets, nets);
    const {preview, after} = await drag(1, 4);
    assert.notDeepEqual(after.part, initial.part);
    assert.deepEqual(preview.nets, nets, "the moving pin is connected during the live drag");
    assert.deepEqual(after.nets, nets, "the moved component retains both nets");
    assert.deepEqual(after.wires[1], initial.wires[1], "the stationary wire keeps both authored arms");
    assert.deepEqual(after.dots[1], initial.dots[1], "the stationary junction stays on the bend");
    assert.notDeepEqual(after.dots[0], initial.dots[0], "the one-arm dot follows the other pin");
    assert.equal(after.wires.length, 3);
    await page.evaluate(() => WaffleNavHost.act("undo"));
    assert.equal((await state()).content, initial.content);
    await page.evaluate(() => WaffleNavHost.act("redo"));
    assert.equal((await state()).content, after.content);
    assert.equal((await drag(-1, -4)).after.content, initial.content, "a later drag collapses the lead and restores all original objects");
    assert.equal((await drag(2, 4, {cancel: true})).after.content, initial.content, "Escape removes the live lead");
    assert.equal((await drag(2, 4, {returnWithin: true})).after.content, initial.content, "returning within the gesture removes the live lead");
    await page.evaluate(() => WaffleNavHost.act("undo"));
    assert.equal((await state()).content, after.content, "neither cancelled nor zero-displacement drags add an undo step");
    await page.evaluate(() => WaffleNavHost.act("redo"));
    const {x, y, step} = await body();
    await page.evaluate(() => { WaffleNavHost.act("drag-object"); });
    await page.waitForFunction(() => WaffleNavHost.tool() === "pick-point");
    await page.mouse.click(x,y);
    await page.waitForFunction(() => WaffleNavHost.drag()?.sticky);
    await page.keyboard.press("Space");
    await page.mouse.click(x - 3 * step, y + 5 * step);
    const rotated = await state();
    assert.notEqual(rotated.part[2], initial.part[2], "Space turns the picked component before placement");
    assert.deepEqual(rotated.nets, nets);
    assert.deepEqual(rotated.wires[1], initial.wires[1]);
    assert.deepEqual(rotated.dots[1], initial.dots[1]);
    // Split wire at a crossing on a pin: the pin already joins both wires, so the split is allowed (#239).
    const pinCross = await page.evaluate(() => {
      const h = WaffleNavHost, doc = h.doc(), p = doc.items.find(i => i.ref === "R1");
      const at = Waffle.pins(p, h.defs().get(p.def), "schematic")[0].at, r = h.canvas().getBoundingClientRect();
      h.edit(() => doc.items.push({id: "cross-h", kind: "wire", points: [[at[0] - 5.08, at[1] + 7.62], [at[0] + 5.08, at[1] + 7.62]]},
        {id: "cross-v", kind: "wire", points: [[at[0], at[1] + 2.54], [at[0], at[1] + 12.7]]}), "Crossing");
      const part = doc.items.find(i => i.ref === "R1");
      h.edit(() => { part.y += 7.62; }, "Move R1");
      const [x, y] = h.view().worldToScreen([at[0], at[1] + 7.62]);
      return {x: r.left + x, y: r.top + y, wires: doc.items.filter(i => i.kind === "wire").length};
    });
    await page.evaluate(() => WaffleNavHost.act("split-wire"));
    await page.mouse.click(pinCross.x, pinCross.y);
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "wire").length), pinCross.wires + 1, "Split wire on a pin crossing splits the wire");
    await page.keyboard.press("Escape");
    assert.deepEqual(errors, []);
    assert.equal(await page.evaluate(() => WaffleUndoStore.stats().mismatch), 0);
    console.log("PASS imported schematic terminal drag through trusted pointer movement, undo, redo, cancellation and rotated placement");
  } finally { await page.close(); }
};
