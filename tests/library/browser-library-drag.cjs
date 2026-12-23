"use strict";

// Library panel placement with a real mouse: dragging a row onto the canvas places the part where it is
// released (no second click), keys work mid-drag, releasing elsewhere cancels, and double-click places.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

async function libraryDrag(browser) {
  const page = await browser.newPage({viewport:{width:1280,height:880}}), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  try {
    await page.goto(pathToFileURL(path.join(__dirname,"../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => globalThis.WaffleNavHost?.doc()?.kind === "pcb");
    await page.evaluate(() => WaffleNavHost.act("library-panel"));
    const id = await page.evaluate(() => WaffleNavHost.project().library.find(d => d.footprint).id);
    const row = page.locator('.panel-library .lib-row[data-def="' + id + '"]');
    // The panel renders its rows lazily after opening; wait until the row stays put.
    await page.waitForFunction(id => { const r = document.querySelector('.panel-library .lib-row[data-def="' + id + '"]');
      if (!r) return false; r.scrollIntoView({block:"center"}); const b = r.getBoundingClientRect(), last = globalThis.__rowAt;
      globalThis.__rowAt = b.top; return last === b.top && b.height > 0; }, id, {polling:100});
    const parts = () => page.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "part").length);
    const placing = () => page.evaluate(() => WaffleNavHost.placing());
    const centre = async locator => { const b = await locator.boundingBox(); return [b.x + b.width / 2, b.y + b.height / 2]; };
    const canvas = await page.locator("#canvas").boundingBox(), target = [canvas.x + canvas.width / 2, canvas.y + canvas.height / 2];

    // Drag onto the canvas, rotate with Space while dragging, release: one rotated part, back to Select.
    const before = await parts();
    await page.mouse.move(...await centre(row));
    await page.mouse.down();
    await page.mouse.move(target[0] - 40, target[1], {steps:12});
    await page.waitForFunction(() => WaffleNavHost.placing());
    await page.keyboard.press("Space");
    await page.mouse.move(...target, {steps:4});
    await page.mouse.up();
    assert.equal(await parts(), before + 1, "releasing over the canvas places the part without another click");
    assert.equal(await placing(), false, "a dragged placement places one part and returns to Select");
    const placed = await page.evaluate(id => WaffleNavHost.doc().items.filter(i => i.kind === "part" && i.def === id).at(-1), id);
    assert.notEqual(((placed.angle % 360) + 360) % 360, 0, "Space during the drag rotates the part being placed");
    const at = await page.evaluate(() => { const c = WaffleNavHost.canvas().getBoundingClientRect(); return {left:c.left, top:c.top}; });
    const expected = await page.evaluate(([x, y]) => WaffleNavHost.view().screenToWorld([x, y]), [target[0] - at.left, target[1] - at.top]);
    const grid = await page.evaluate(() => WaffleNavHost.doc().grid || 1);
    assert.ok(Math.abs(placed.x - expected[0]) <= grid && Math.abs(placed.y - expected[1]) <= grid, "the part lands where it was released");
    await page.evaluate(() => WaffleNavHost.act("undo"));
    assert.equal(await parts(), before, "the dragged placement is one undo step");

    // Releasing away from the canvas cancels.
    await page.mouse.move(...await centre(row));
    await page.mouse.down();
    await page.mouse.move(...target, {steps:12});
    await page.waitForFunction(() => WaffleNavHost.placing());
    await page.mouse.move(...await centre(row), {steps:12});
    await page.mouse.up();
    assert.equal(await parts(), before, "releasing outside the canvas places nothing");
    assert.equal(await placing(), false, "releasing outside the canvas ends placement");

    // Escape ends the drag, before the canvas and over it, and is spent on that: the selection stays.
    for (const over of [false, true]) {
      const kept = await page.evaluate(() => { const h = WaffleNavHost, i = h.doc().items.find(i => i.kind === "part"); h.select([i.id], i.id); return i.id; });
      await page.mouse.move(...await centre(row));
      await page.mouse.down();
      const from = await centre(row);
      await page.mouse.move(...over ? target : [from[0] + 6, from[1] + 6], {steps:6});
      if (over) await page.waitForFunction(() => WaffleNavHost.placing());
      await page.keyboard.press("Escape");
      if (!over) assert.deepEqual(await page.evaluate(() => WaffleNavHost.selection()), [kept], "Escape does one thing");
      assert.equal(await placing(), false);
      await page.mouse.move(target[0] + 20, target[1], {steps:6});
      await page.mouse.up();
      assert.equal(await placing(), false, "the row is no longer in the hand");
      assert.equal(await parts(), before, "nothing was placed");
    }

    // Over the 3D view too, the row goes first and the view's Move mode stays.
    await page.evaluate(() => WaffleNavHost.act("view-3d"));
    await page.waitForFunction(() => globalThis.Waffle3D?.isOpen?.(document.querySelector("#canvas").parentElement));
    await page.evaluate(() => WaffleNavHost.act("move-object"));
    const moveMode = page.locator(".v3d-hud", {hasText:"3D Move"});
    await moveMode.waitFor();
    const lift = await centre(row);
    await page.mouse.move(...lift);
    await page.mouse.down();
    await page.mouse.move(lift[0] + 6, lift[1] + 6, {steps:4});
    assert.equal(await page.evaluate(() => WaffleNavHost.liveTool()?.name), "placement", "control: the row is in the hand");
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(() => WaffleNavHost.editInProgress()), false, "one Escape puts the row back");
    assert.equal(await moveMode.count(), 1, "and leaves Move mode on");
    await page.mouse.up();
    await page.evaluate(() => WaffleNavHost.act("view-2d"));

    // Double-click places (the part follows the pointer); it no longer opens the editor.
    await row.dblclick();
    assert.equal(await placing(), true, "double-click starts placing the component");
    assert.equal(await page.locator("dialog[open]").count(), 0, "double-click does not open an editor");
    await page.keyboard.press("Escape");

    // A library-file component dragged over the canvas and cancelled leaves the project unchanged.
    const panel = page.locator(".panel-library");
    const fileDef = await page.evaluate(id => {
      const def = Waffle.clone(WaffleNavHost.defs().get(id)); def.id = "drag-file-part"; def.name = "Drag file part";
      WaffleLibrary.sourceStore.save([{id:"drag-file", name:"Drag file", path:"drag.atrlib", defs:[def]}]);
      WaffleLibraryPanelUI.mountPanel().render();
      return def.id;
    }, id);
    await panel.getByLabel("Library source", {exact:true}).selectOption("drag-file");
    const fileRow = panel.locator('.lib-row[data-def="' + fileDef + '"]');
    await fileRow.waitFor();
    const library = () => page.evaluate(() => WaffleNavHost.project().library.length);
    const libraryBefore = await library();
    await page.mouse.move(...await centre(fileRow));
    await page.mouse.down();
    await page.mouse.move(...target, {steps:12});
    await page.waitForFunction(() => WaffleNavHost.placing());
    await page.mouse.move(...await centre(fileRow), {steps:12});
    await page.mouse.up();
    assert.equal(await library(), libraryBefore, "a cancelled drag does not leave the file component in the project");
    assert.equal(await parts(), before);

    // Dropping it on the board adds it to the project and places it.
    await page.mouse.move(...await centre(fileRow));
    await page.mouse.down();
    await page.mouse.move(...target, {steps:12});
    await page.waitForFunction(() => WaffleNavHost.placing());
    await page.mouse.up();
    assert.equal(await library(), libraryBefore + 1);
    assert.equal(await parts(), before + 1, "a library-file component places on release");

    // A stub entry loads while it is dragged: placement starts once it arrives, and a release before then
    // cancels for good instead of arming placement late.
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleLibrarySourcesUI");
      const real = globalThis.__realSources = WaffleLibrarySources;
      globalThis.WaffleLibrarySources = {...real, load(lib, id) {
        if (id !== "drag-stub-part") return real.load(lib, id);
        const def = WaffleLibrary.sourceStore.list().find(l => l.id === "drag-file").defs.find(d => d.id === id);
        const full = {...def}; delete full.stub;
        return new Promise(done => setTimeout(() => done(full), globalThis.__stubDelay));
      }};
      const lib = WaffleLibrary.sourceStore.list().find(l => l.id === "drag-file");
      lib.defs.push({...lib.defs[0], id:"drag-stub-part", name:"Drag stub part", stub:{kind:"test"}});
      WaffleLibrary.sourceStore.save([lib]);
      WaffleLibraryPanelUI.mountPanel().render();
    });
    const stubRow = panel.locator('.lib-row[data-def="drag-stub-part"]');
    await stubRow.waitFor();
    const stubLibrary = await library(), stubParts = await parts();
    await page.evaluate(() => { globalThis.__stubDelay = 1200; });
    await page.mouse.move(...await centre(stubRow));
    await page.mouse.down();
    await page.mouse.move(...target, {steps:6});
    await page.mouse.up();
    await page.waitForTimeout(1600);
    assert.equal(await placing(), false, "a stub that loads after the release does not arm placement");
    assert.equal(await library(), stubLibrary);
    await page.evaluate(() => { globalThis.__stubDelay = 300; });
    await page.mouse.move(...await centre(stubRow));
    await page.mouse.down();
    await page.mouse.move(...target, {steps:6});
    await page.waitForFunction(() => WaffleNavHost.placing());
    await page.mouse.up();
    assert.equal(await parts(), stubParts + 1, "a stub placed once loaded lands on release");
    await page.evaluate(() => { globalThis.WaffleLibrarySources = globalThis.__realSources; });
    await panel.getByLabel("Library source", {exact:true}).selectOption({index:0});

    // On a schematic sheet the dragged symbol is placed on release too (the placement script may load cold).
    await page.evaluate(() => WaffleNavHost.selectDocument(WaffleNavHost.project().documents.find(d => d.kind === "schematic").id));
    await page.waitForFunction(() => WaffleNavHost.doc().kind === "schematic");
    const symbolId = await page.evaluate(() => WaffleNavHost.project().library.find(d => d.symbol).id);
    const symbolRow = panel.locator('.lib-row[data-def="' + symbolId + '"]');
    await symbolRow.waitFor();
    const sheetParts = await parts();
    const sheet = await page.locator("#canvas").boundingBox(), drop = [sheet.x + sheet.width / 2, sheet.y + sheet.height / 2];
    await page.mouse.move(...await centre(symbolRow));
    await page.mouse.down();
    await page.mouse.move(...drop, {steps:12});
    await page.mouse.up();
    await page.waitForFunction(n => WaffleNavHost.doc().items.filter(i => i.kind === "part").length === n + 1, sheetParts);
    await page.waitForFunction(() => !WaffleNavHost.placing());

    // Split view: crossing the inactive pane on the way leaves it alone; releasing over it activates it and
    // places the part there.
    await page.evaluate(() => WaffleNavHost.act("split-right"));
    await page.waitForSelector("#canvas-2");
    await page.waitForTimeout(400);
    const activeId = () => page.evaluate(() => WaffleNavHost.canvas().id);
    const first = await activeId(), other = first === "canvas" ? "#canvas-2" : "#canvas";
    const mid = async sel => centre(page.locator(sel));
    const otherPoint = await mid(other), activePoint = await mid("#" + first);
    const activeParts = await parts();
    await page.mouse.move(...await centre(symbolRow));
    await page.mouse.down();
    await page.mouse.move(...otherPoint, {steps:10});
    await page.mouse.move(...activePoint, {steps:10});
    await page.mouse.up();
    await page.waitForFunction(() => !WaffleNavHost.placing());
    assert.equal(await activeId(), first, "crossing the inactive pane does not activate it");
    assert.equal(await parts(), activeParts + 1, "the part lands in the pane it was released over");
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await page.mouse.move(...await centre(symbolRow));
    await page.mouse.down();
    const counts = () => page.evaluate(() => Object.fromEntries(WaffleNavHost.project().documents.map(d => [d.id, (d.items || []).filter(i => i.kind === "part").length])));
    const countsBefore = await counts();
    await page.mouse.move(...activePoint, {steps:10});
    await page.mouse.move(...otherPoint, {steps:10});
    await page.mouse.up();
    await page.waitForFunction(() => !WaffleNavHost.placing());
    assert.equal(await activeId(), other.slice(1), "releasing over the inactive pane activates it");
    const countsAfter = await counts(), target2 = await page.evaluate(() => WaffleNavHost.doc().id);
    assert.equal(countsAfter[target2], countsBefore[target2] + 1, "the part is placed in the pane it was released over");
    await page.evaluate(() => WaffleNavHost.act("split-close"));
    assert.deepEqual(errors, []);
    console.log("PASS library drag places on release with live keys, cancels off the canvas, and double-click places");
  } finally { await page.close(); }
}

if (require.main === module)
  require("../support/standalone-chromium.cjs")({channel:"chrome"}, libraryDrag, error => { console.error(error); process.exitCode = 1; });
module.exports = libraryDrag;
