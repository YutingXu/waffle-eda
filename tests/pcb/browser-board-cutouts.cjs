"use strict";
// Board cutout controls browser integration test (Issue #239 Task 2):
//   - Design › Board Shape menu entries & PCB Active Bar GROUPS.polygon sticky-flyout entries
//   - Board Shape tool Cutouts tab: parametric add (rect, rounded, slot, circle), selection highlight,
//     parametric edit (with board origin), corner rounding, invalid placement danger notice, delete & Undo,
//     From Selected Objects
//   - Inspector Board Shape Cutouts subsection: count badge, row delete, Manage cutouts… opens Cutouts tab
//   - Canvas draw tools board-cutout-rect & board-cutout-poly (valid placement + invalid rejection)
//   - board-edit-vertices on cutouts: dragged cutout preview stroke + crossing/misplaced rejection on drop
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const URL = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;

async function worldToClient(page, pt) {
  return page.evaluate(p => {
    const h = WaffleNavHost, box = h.canvas().getBoundingClientRect(), s = h.view().worldToScreen(p);
    return [box.left + s[0], box.top + s[1]];
  }, pt);
}

async function clickWorld(page, pt) {
  const [x, y] = await worldToClient(page, pt);
  await page.mouse.click(x, y);
}

// A number field commits once numeric-fields.js has loaded and evaluated the entry (#128), so wait for it
// before reading the board.
async function setField(locator, value) {
  await locator.fill(String(value));
  await locator.dispatchEvent("change");
  await locator.page().evaluate(() => WaffleLazy.finishNumericEdits());
}

module.exports = async function run(browser) {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(15000);
  try {
    await page.addInitScript(() => {
      globalThis.ATRIUM_UNDO_VERIFY = "throw";
      if (!sessionStorage.getItem("board-cutout-test")) {
        sessionStorage.setItem("board-cutout-test", "1");
        localStorage.clear();
        localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.efficiency": "always", "general.startPage": "always"}}));
      }
    });
    await page.goto(URL);
    await page.waitForFunction(() => document.querySelector("dialog[open] [data-start-action=demo]") || globalThis.WaffleNavHost?.project?.()?.documents?.length > 1, null, {timeout: 30000});
    await page.waitForFunction(() => {
      if (globalThis.WaffleNavHost?.project?.()?.documents?.some(d => d.kind === "pcb") && !document.querySelector("dialog.sp-dialog[open]")) return true;
      const now = Date.now();
      if (!(globalThis.__demoAt > now - 1500)) { globalThis.__demoAt = now; document.querySelector("dialog[open] [data-start-action=demo]")?.click(); }
      return false;
    }, null, {timeout: 45000});

    // Clean 60 x 40 mm rectangular board with zero cutouts.
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleBoardShapeUI", "WaffleBoardShapeEditing", "WafflePCBDrawUI"]);
      const H = WaffleNavHost, S = WaffleBoardShape;
      const d = H.project().documents.find(x => x.kind === "pcb");
      await H.selectDocument(d.id);
      d.grid = 1;
      H.edit(() => {
        d.items = [];
        delete d.origin;
        S.apply(d, S.rect({x: 0, y: 40, width: 60, height: 40}), "wizard");
      });
      const v = H.view();
      v.restoreCamera({...v.camera(), cx: 30, cy: 20, scale: 12});
      H.select([]);
      H.inspect();
      H.redraw();
    });

    // 1. Design › Board Shape submenu & Active Bar GROUPS.polygon entries.
    const menuActions = await page.evaluate(() =>
      [...document.querySelectorAll('#sub-design-board-shape [role="menuitem"][data-action]')].map(b => b.dataset.action)
    );
    assert.ok(menuActions.includes("board-cutouts"), "Board cutouts… in Design › Board Shape");
    assert.ok(menuActions.includes("board-cutout-rect"), "Place rectangular cutout in Design › Board Shape");
    assert.ok(menuActions.includes("board-cutout-poly"), "Place polygonal cutout in Design › Board Shape");

    const polyBtn = page.locator('#tools button.tool[data-tool-group="polygon"]');
    await polyBtn.waitFor({state: "visible"});
    await polyBtn.click({button: "right"});
    const flyout = page.locator("#active-bar-flyout");
    await flyout.waitFor({state: "visible"});
    const flyoutLabels = await flyout.locator('[role="menuitem"] > span:first-child').allTextContents();
    assert.ok(flyoutLabels.includes("Place polygonal board cutout"), "Active Bar flyout includes Place polygonal board cutout");
    assert.ok(flyoutLabels.includes("Place rectangular board cutout"), "Active Bar flyout includes Place rectangular board cutout");
    await flyout.getByRole("menuitem", {name: "Place rectangular board cutout"}).click();
    await page.waitForFunction(() => globalThis.WafflePCBDrawUI?.session?.id === "board-cutout-rect");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !globalThis.WafflePCBDrawUI?.session);

    // 2. Open Board cutouts… via action: starts in Add mode when 0 cutouts exist.
    await page.evaluate(() => WaffleNavHost.act("board-cutouts"));
    const surface = page.locator('[data-tool-surface="board-shape"]');
    await surface.waitFor({state: "visible"});
    const cutPanel = surface.locator("#bsh-panel-cutouts");
    await cutPanel.waitFor({state: "visible"});
    const primaryBtn = surface.locator(".bsh-primary");
    assert.equal(await primaryBtn.textContent(), "Add cutout");
    assert.equal(await primaryBtn.isDisabled(), false, "default centered rectangle cutout is valid");

    // Test invalid placement: move X outside the board -> danger notice + disabled primary.
    await setField(cutPanel.getByLabel("Lower-left X (mm)"), "75");
    await cutPanel.locator('.ui-notice[data-tone="danger"]').waitFor({state: "visible"});
    assert.equal(await primaryBtn.isDisabled(), true, "invalid cutout disables Add Cutout");
    assert.equal(await cutPanel.locator(".bsh-cutout-bad").count(), 1, "preview marks invalid cutout in danger style");

    // Fix X back inside board and add Rectangular cutout (10 x 6 at LL [10, 20]).
    await setField(cutPanel.getByLabel("Lower-left X (mm)"), "10");
    await setField(cutPanel.getByLabel("Lower-left Y (mm)"), "20");
    await setField(cutPanel.getByLabel("Width (mm)"), "10");
    await setField(cutPanel.getByLabel("Height (mm)"), "6");
    assert.equal(await primaryBtn.isDisabled(), false);
    await primaryBtn.click();

    await page.waitForFunction(() => WaffleBoardShape.fresh(WaffleNavHost.doc())?.cutouts?.length === 1);
    assert.equal(await cutPanel.locator(".bsh-cutout-sel").count(), 1, "newly added cutout is highlighted in preview");

    // Edit the selected rectangular cutout width from 10 to 12, then try invalid width 60 (refused).
    await setField(cutPanel.getByLabel("Width (mm)"), "12");
    let c0Dims = await page.evaluate(() => {
      const c = WaffleBoardShape.fresh(WaffleNavHost.doc()).cutouts[0];
      const b = WaffleBoardShape.contourBounds(c);
      return [+(b[2] - b[0]).toFixed(3), +(b[3] - b[1]).toFixed(3)];
    });
    assert.deepEqual(c0Dims, [12, 6], "parametric width edit commits");

    await setField(cutPanel.getByLabel("Width (mm)"), "60");
    await cutPanel.locator('.ui-notice[data-tone="danger"]').waitFor({state: "visible"});
    c0Dims = await page.evaluate(() => {
      const c = WaffleBoardShape.fresh(WaffleNavHost.doc()).cutouts[0];
      const b = WaffleBoardShape.contourBounds(c);
      return [+(b[2] - b[0]).toFixed(3), +(b[3] - b[1]).toFixed(3)];
    });
    assert.deepEqual(c0Dims, [12, 6], "invalid parametric edit leaves cutout unchanged");

    // Round corners on Cutout 1.
    await cutPanel.getByRole("button", {name: "Round corners"}).click();
    const arcCount = await page.evaluate(() => WaffleBoardShape.fresh(WaffleNavHost.doc()).cutouts[0].filter(g => g.kind === "arc").length);
    assert.equal(arcCount, 4, "round corners added 4 fillet arcs to cutout");

    // Chamfered cutout edit preservation: convert Cutout 1 to chamfered rect, edit Chamfer size & Width -> stays chamfered!
    await page.evaluate(() => {
      const H = WaffleNavHost, S = WaffleBoardShape, E = WaffleBoardShapeEditing;
      const cur = S.current(H.doc(), {fitArcs: true});
      const c = {style: "chamfer", size: 1};
      const chamf = S.rect({x: 10, y: 20, width: 12, height: 6, corners: {bl: c, br: c, tr: c, tl: c}}).contour;
      H.edit(() => S.apply(H.doc(), E.replaceCutout(cur, 0, chamf), cur.source));
    });
    await cutPanel.getByLabel("Chamfer size (mm)").waitFor({state: "visible"});
    assert.equal(await cutPanel.getByLabel("Corner radius (mm)").count(), 0, "chamfered cutout does not show Corner radius");
    await setField(cutPanel.getByLabel("Chamfer size (mm)"), "1.5");
    await setField(cutPanel.getByLabel("Width (mm)"), "14");
    const chamfAfter = await page.evaluate(() => {
      const rc = WaffleBoardShapeEditing.analyze({contour: WaffleBoardShape.fresh(WaffleNavHost.doc()).cutouts[0]});
      return {width: +rc.width.toFixed(3), styles: Object.values(rc.corners).map(c => c.style), sizes: Object.values(rc.corners).map(c => +c.size.toFixed(3))};
    });
    assert.equal(chamfAfter.width, 14, "chamfered cutout width updated");
    assert.deepEqual(chamfAfter.styles, ["chamfer", "chamfer", "chamfer", "chamfer"], "chamfered cutout preserves chamfer style on edit");
    assert.deepEqual(chamfAfter.sizes, [1.5, 1.5, 1.5, 1.5], "chamfered cutout preserves updated chamfer size");

    // Mixed-corner cutout edit preservation: omits uniform Corner radius / Chamfer size field and preserves corners on Width edit.
    await page.evaluate(() => {
      const H = WaffleNavHost, S = WaffleBoardShape, E = WaffleBoardShapeEditing;
      const cur = S.current(H.doc(), {fitArcs: true});
      const mixed = S.rect({x: 10, y: 20, width: 14, height: 6, corners: {
        bl: {style: "chamfer", size: 1}, br: {style: "radius", size: 1}, tr: {style: "sharp", size: 0}, tl: {style: "sharp", size: 0}
      }}).contour;
      H.edit(() => S.apply(H.doc(), E.replaceCutout(cur, 0, mixed), cur.source));
    });
    await cutPanel.locator(".ui-section-head", {hasText: "Mixed-corner rect"}).waitFor({state: "visible"});
    assert.equal(await cutPanel.getByLabel("Corner radius (mm)").count(), 0, "mixed cutout omits Corner radius");
    assert.equal(await cutPanel.getByLabel("Chamfer size (mm)").count(), 0, "mixed cutout omits Chamfer size");
    await setField(cutPanel.getByLabel("Width (mm)"), "12");
    const mixedAfter = await page.evaluate(() => {
      const rc = WaffleBoardShapeEditing.analyze({contour: WaffleBoardShape.fresh(WaffleNavHost.doc()).cutouts[0]});
      return {width: +rc.width.toFixed(3), bl: rc.corners.bl.style, br: rc.corners.br.style, tr: rc.corners.tr.style, tl: rc.corners.tl.style};
    });
    assert.deepEqual(mixedAfter, {width: 12, bl: "chamfer", br: "radius", tr: "sharp", tl: "sharp"}, "mixed-corner cutout preserves all corners on width edit");

    // Add a Circular cutout via + button.
    await cutPanel.getByRole("button", {name: "New cutout"}).click();
    await cutPanel.getByLabel("Shape", {exact: true}).selectOption("circle");
    await setField(cutPanel.getByLabel("Diameter (mm)"), "6");
    await setField(cutPanel.getByLabel("Centre X (mm)"), "40");
    await setField(cutPanel.getByLabel("Centre Y (mm)"), "20");
    await primaryBtn.click();
    await page.waitForFunction(() => WaffleBoardShape.fresh(WaffleNavHost.doc())?.cutouts?.length === 2);
    const circInfo = await page.evaluate(() => WaffleBoardShapeEditing.analyzeCircle(WaffleBoardShape.fresh(WaffleNavHost.doc()).cutouts[1]));
    assert.deepEqual(circInfo, {center: [40, 20], r: 3, diameter: 6}, "circular cutout added and recognized");

    // Edit circle diameter with a custom board origin (verifying toUser/fromUser round-trip).
    await page.evaluate(() => {
      const H = WaffleNavHost, S = WaffleBoardShape;
      H.edit(() => S.setOrigin(H.doc(), [0, 40]));
    });
    await page.waitForTimeout(50);
    await setField(cutPanel.getByLabel("Diameter (mm)"), "8");
    const circUpdated = await page.evaluate(() => WaffleBoardShapeEditing.analyzeCircle(WaffleBoardShape.fresh(WaffleNavHost.doc()).cutouts[1]));
    assert.deepEqual(circUpdated, {center: [40, 20], r: 4, diameter: 8}, "circle diameter edited preserving center under board origin");

    // Delete Cutout 2 via #i-delete icon button, then Undo to restore it.
    await cutPanel.getByRole("button", {name: "Delete cutout 2"}).click();
    await page.waitForFunction(() => WaffleBoardShape.fresh(WaffleNavHost.doc())?.cutouts?.length === 1);
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await page.waitForFunction(() => WaffleBoardShape.fresh(WaffleNavHost.doc())?.cutouts?.length === 2);

    // Add From Selected Objects: create a closed graphic rectangle inside the board, select it, add via Cutouts tab.
    await page.evaluate(() => {
      const H = WaffleNavHost;
      H.edit(() => {
        H.doc().items.push({id: "g-cut", kind: "graphic", layer: "Mechanical 1", width: 0.1, closed: true, points: [[48, 8], [54, 8], [54, 14], [48, 14]]});
      });
      H.select(["g-cut"], "g-cut");
    });
    await cutPanel.getByRole("button", {name: "New cutout"}).click();
    await cutPanel.getByLabel("Shape", {exact: true}).selectOption("selection");
    await page.waitForFunction(() => !document.querySelector('[data-tool-surface="board-shape"] .bsh-primary')?.disabled);
    await primaryBtn.click();
    await page.waitForFunction(() => WaffleBoardShape.fresh(WaffleNavHost.doc())?.cutouts?.length === 3);

    // Close the Board Shape tool so we can test Inspector controls.
    await page.evaluate(() => WaffleToolSurface.get("board-shape")?.close());
    await surface.waitFor({state: "detached"});

    // 3. Inspector cutout controls: count badge, row delete, Manage cutouts… opens Cutouts tab.
    await page.evaluate(() => {
      WaffleNavHost.select([]);
      WaffleWorkbench.revealPanel("properties");
      WaffleNavHost.inspect();
    });
    const bshSummary = page.locator("#inspector details.inspector-disclosure > summary", {hasText: "Board shape"});
    await bshSummary.waitFor({state: "visible"});
    await bshSummary.click();
    const inspCutouts = page.locator("#inspector .bsh-section .ui-section").filter({has: page.locator(".ui-section-title", {hasText: /^Cutouts$/})});
    await inspCutouts.waitFor({state: "visible"});
    assert.equal(await inspCutouts.locator(".ui-count").textContent(), "3", "Inspector displays the cutout count");
    // A cutout's delete shows on its row's hover, as every row's actions do.
    await inspCutouts.getByRole("listitem").filter({hasText: "Cutout 3"}).hover();
    await inspCutouts.getByRole("button", {name: "Delete cutout 3"}).click();
    await page.waitForFunction(() => WaffleBoardShape.fresh(WaffleNavHost.doc())?.cutouts?.length === 2);
    // Properties follow an edit in the next animation frame (ce54d4c9, the #295 stack).
    await page.evaluate(() => new Promise(r => requestAnimationFrame(() => r())));
    assert.equal(await inspCutouts.locator(".ui-count").textContent(), "2", "Inspector updates the count after delete");
    await inspCutouts.getByRole("button", {name: "Manage cutouts…"}).click();
    await surface.waitFor({state: "visible"});
    await cutPanel.waitFor({state: "visible"});
    await page.evaluate(() => WaffleToolSurface.get("board-shape")?.close());
    await surface.waitFor({state: "detached"});

    // 4. Canvas draw tools: board-cutout-rect & board-cutout-poly.
    await page.evaluate(() => WaffleNavHost.act("board-cutout-rect"));
    await page.waitForFunction(() => globalThis.WafflePCBDrawUI?.session?.id === "board-cutout-rect");
    // Valid rectangle inside board [46, 28] -> [54, 34].
    await clickWorld(page, [46, 28]);
    await clickWorld(page, [54, 34]);
    await page.waitForFunction(() => WaffleBoardShape.fresh(WaffleNavHost.doc())?.cutouts?.length === 3);
    // Invalid rectangle crossing board right edge [55, 28] -> [65, 34] must be rejected.
    await clickWorld(page, [55, 28]);
    await clickWorld(page, [65, 34]);
    await page.waitForTimeout(50);
    assert.equal(await page.evaluate(() => WaffleBoardShape.fresh(WaffleNavHost.doc())?.cutouts?.length), 3, "crossing rect cutout rejected");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !globalThis.WafflePCBDrawUI?.session);

    // board-cutout-poly: draw a valid triangle cutout [26, 28], [32, 28], [29, 34].
    await page.evaluate(() => WaffleNavHost.act("board-cutout-poly"));
    await page.waitForFunction(() => globalThis.WafflePCBDrawUI?.session?.id === "board-cutout-poly");
    await clickWorld(page, [26, 28]);
    await clickWorld(page, [32, 28]);
    await clickWorld(page, [29, 34]);
    await page.keyboard.press("Enter");
    await page.waitForFunction(() => WaffleBoardShape.fresh(WaffleNavHost.doc())?.cutouts?.length === 4);
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !globalThis.WafflePCBDrawUI?.session);

    // 5. board-edit-vertices on cutout: drag vertex inside board succeeds, drag outside board is rejected.
    const triBefore = await page.evaluate(() => {
      const c = WaffleBoardShape.fresh(WaffleNavHost.doc()).cutouts[3];
      return c.map(g => WaffleBoardShape.head(g));
    });
    const vtx = triBefore[0];
    await page.evaluate(() => WaffleNavHost.act("board-edit-vertices"));
    await page.waitForFunction(() => globalThis.WafflePCBDrawUI?.session?.id === "board-edit-vertices");

    // Drag vertex 0 slightly inside the board ([26, 28] -> [25, 28]).
    const [sx0, sy0] = await worldToClient(page, vtx);
    const [sxGood, syGood] = await worldToClient(page, [vtx[0] - 1, vtx[1]]);
    await page.mouse.move(sx0, sy0);
    await page.mouse.down();
    await page.mouse.move(sxGood, syGood, {steps: 4});
    await page.mouse.up();
    const triAfterGood = await page.evaluate(() => WaffleBoardShape.fresh(WaffleNavHost.doc()).cutouts[3].map(g => WaffleBoardShape.head(g)));
    assert.notDeepEqual(triAfterGood[0], vtx, "valid cutout vertex drag commits");

    // Drag that same vertex outside the board outline (x = -10) -> must be rejected!
    const [sx1, sy1] = await worldToClient(page, triAfterGood[0]);
    const [sxBad, syBad] = await worldToClient(page, [-10, triAfterGood[0][1]]);
    await page.mouse.move(sx1, sy1);
    await page.mouse.down();
    await page.mouse.move(sxBad, syBad, {steps: 4});
    await page.mouse.up();
    const triAfterBad = await page.evaluate(() => WaffleBoardShape.fresh(WaffleNavHost.doc()).cutouts[3].map(g => WaffleBoardShape.head(g)));
    assert.deepEqual(triAfterBad, triAfterGood, "cutout vertex drag crossing board outline is rejected");

    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !globalThis.WafflePCBDrawUI?.session);

    // 6. Undo of an outline edit gives the cutouts back, and the next outline edit keeps them (issue 913).
    const shape = () => page.evaluate(() => {
      const d = WaffleNavHost.doc(), holes = d => WaffleBoardShape.holes(d).map(h => WaffleBoardShape.boundsOf(h));
      return {corner: d.outline.reduce((a, p) => p[0] + p[1] > a[0] + a[1] ? p : a), stored: d.boardShape.cutouts.length, read: holes(d), parsed: holes(JSON.parse(JSON.stringify(d)))};
    });
    const dragCorner = async (dx, dy) => {
      const {corner: [x, y]} = await shape();
      await page.evaluate(() => WaffleNavHost.act("board-edit-vertices"));
      await page.waitForFunction(() => globalThis.WafflePCBDrawUI?.session?.id === "board-edit-vertices");
      await page.mouse.move(...await worldToClient(page, [x, y]));
      await page.mouse.down();
      await page.mouse.move(...await worldToClient(page, [x + dx, y + dy]), {steps: 4});
      await page.mouse.up();
      await page.waitForFunction(p => !WaffleNavHost.doc().outline.some(q => q[0] === p[0] && q[1] === p[1]), [x, y]);
      await page.keyboard.press("Escape");
      await page.waitForFunction(() => !globalThis.WafflePCBDrawUI?.session);
    };
    const start = await shape();
    assert.equal(start.read.length, 4);
    await dragCorner(1, 1);
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await page.waitForFunction(p => WaffleNavHost.doc().outline.some(q => q[0] === p[0] && q[1] === p[1]), start.corner);
    const undone = await shape();
    assert.deepEqual(undone.read, undone.parsed, "after Undo the board reads its cutouts as a file opened now does");
    assert.deepEqual(undone.read, start.read);
    await dragCorner(1, 0);
    const next = await shape();
    assert.equal(next.stored, 4, "the next outline edit keeps the cutouts");
    assert.deepEqual(next.read, start.read);

    // 7. Typed coordinates keep the cutouts, and an outline that leaves one outside is refused in the dialog.
    await page.evaluate(() => { WaffleNavHost.select([]); WaffleNavHost.flushChrome?.(); });
    await page.evaluate(() => {
      const section = [...document.querySelectorAll("#inspector summary")].find(s => s.textContent.trim() === "Document settings");
      if (!section.parentElement.open) section.click();
    });
    await page.locator("#inspector").getByRole("button", {name: "Edit perimeter"}).click();
    const typed = page.locator('dialog[open][aria-label="Board perimeter"]'), apply = typed.getByRole("button", {name: "Apply"});
    const [left, top, right, bottom] = await page.evaluate(() => WaffleBoardShape.boundsOf(WaffleNavHost.doc().outline));
    const rows = (x, y) => [[left, top], [x, top], [x, y], [left, y]].map(p => p.join(" mm, ") + " mm").join("\n");
    await typed.locator("textarea").fill(rows(left + 1, top + 1));
    await apply.click();
    await typed.getByText("A cutout would end up outside the board").waitFor();
    assert.deepEqual(await shape(), next, "a refused outline changes nothing");
    await typed.locator("textarea").fill(rows(right + 3, bottom + 3));
    await apply.click();
    await typed.waitFor({state: "detached"});
    const keyed = await shape();
    assert.deepEqual(keyed.corner, [right + 3, bottom + 3]);
    assert.equal(keyed.stored, 4, "typed coordinates keep the cutouts");
    assert.deepEqual(keyed.read, start.read);

    assert.deepEqual(errors, []);
    console.log("PASS browser-board-cutouts: menus, Active Bar, Cutouts tab, Inspector, canvas draw tools, vertex edit validation");
  } finally {
    await page.close();
  }
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"},
    browser => module.exports(browser),
    error => { console.error(error); process.exitCode = 1; }
  );
}
