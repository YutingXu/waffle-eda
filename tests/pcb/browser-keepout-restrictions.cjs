"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

async function keepoutRestrictions(browser) {
  const page = await browser.newPage({viewport: {width: 1280, height: 880}, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.evaluate(async () => {
      const h = WaffleNavHost, project = Waffle.project("Keepout UI", []), board = Waffle.sheet("pcb", "Board");
      board.outline = [[0, 0], [30, 0], [30, 20], [0, 20]];
      board.grid = .5;
      board.items.push(
        {id: "ko-a", kind: "graphic", layer: "Top", keepout: true, fill: true, closed: true, width: 0, points: [[2, 2], [10, 2], [10, 10], [2, 10]]},
        {id: "tr-a", kind: "track", layer: "Top", net: "SIG", width: .25, points: [[4, 4], [8, 4]]},
        {id: "via-a", kind: "via", x: 6, y: 7, diameter: .6, drill: .3, net: "SIG"},
        {id: "ko-b", kind: "graphic", layer: "Keepout", fill: true, closed: true, width: 0, points: [[14, 2], [20, 2], [20, 8], [14, 8]], keepoutRestrictions: 5}, // via | copper
        {id: "ko-trk", kind: "track", layer: "Top", keepout: true, width: .3, points: [[14, 12], [22, 12]], keepoutRestrictions: 3} // via | track
      );
      project.library.push({
        id: "fp-ko",
        name: "FP_KO",
        prefix: "U",
        footprint: {
          name: "FP_KO",
          pads: [{number: "1", x: -2, y: 0, w: 1, h: 1, shape: "rect", layer: "Top"}],
          shapes: [
            {kind: "path", points: [[0, -1], [2, -1], [2, 1], [0, 1]], closed: true, fill: true, width: 0, layer: "Keepout"}
          ]
        }
      });
      project.documents = [board];
      await h.replaceProject(project, {copy: true, force: true});
      await h.prepareLaunch();
      await WaffleLazy.need(["WafflePCBDraw", "WafflePCBSelectionInspector", "WaffleRules"]);
      h.setLayer("Top");
      h.view().fit(h.doc(), h.defs(), "board");
      h.redraw();
    });

    const inspector = page.locator("#inspector");

    // 1. Placement properties in #inspector AND mid-placement Tab dialog.
    await page.evaluate(() => WaffleNavHost.act("pcb-keepout-fill"));
    const toolTrackBox = inspector.locator('input[data-keepout-restriction="track"]');
    await toolTrackBox.waitFor();
    assert.equal(await inspector.locator("input[data-keepout-restriction]").count(), 5, "placement Properties shows all 5 restriction checkboxes");

    // Verify .ui-checkbox-row layout inside #inspector (must NOT be split by space-between).
    const layout = await inspector.locator(".ui-checkbox-list .ui-checkbox-row").first().evaluate(row => {
      const box = row.querySelector("input.ui-checkbox").getBoundingClientRect();
      const span = row.querySelector("span").getBoundingClientRect();
      const style = getComputedStyle(row);
      return {justify: style.justifyContent, gapPx: span.left - box.right, rowWidth: row.getBoundingClientRect().width};
    });
    assert.notEqual(layout.justify, "space-between", "#inspector label rule must not override .ui-checkbox-row with space-between");
    assert.ok(layout.gapPx >= 0 && layout.gapPx <= 14, "checkbox and caption sit adjacent (gap " + layout.gapPx + "px, row " + layout.rowWidth + "px)");

    // Press Tab mid-placement -> Tab dialog opens with the 5 checkboxes; toggle Tracks off and resume.
    await page.locator("#canvas").focus();
    await page.keyboard.press("Tab");
    const tabDlg = page.locator("dialog.pcbdraw-props[open]");
    await tabDlg.waitFor();
    assert.equal(await tabDlg.locator("input[data-keepout-restriction]").count(), 5, "Tab dialog shows all 5 restriction checkboxes");
    await tabDlg.locator('input[data-keepout-restriction="track"]').uncheck();
    await tabDlg.getByRole("button", {name: "Resume"}).click();
    await tabDlg.waitFor({state: "detached"});

    // Place a keepout fill on the canvas and check its stored mask (29 = all except track).
    const pts = await page.evaluate(() => {
      const h = WaffleNavHost, r = h.canvas().getBoundingClientRect();
      return [[22, 2], [26, 6]].map(p => { const [x, y] = h.view().worldToScreen(p); return [r.left + x, r.top + y]; });
    });
    await page.mouse.click(...pts[0]);
    await page.mouse.click(...pts[1]);
    await page.keyboard.press("Escape");
    const placedMask = await page.evaluate(() => {
      const placed = WaffleNavHost.doc().items.at(-1);
      WafflePCBDraw.prefs.keepout.restrictions = 31;
      return placed.keepoutRestrictions;
    });
    assert.equal(placedMask, 29, "newly placed keepout inherits Tab dialog restriction mask");

    // 2. Single-select keepout: toggle bit -> DRC reacts, keyboard focus stays, undo/redo works.
    await page.evaluate(() => { WaffleNavHost.select(["ko-a"]); WaffleNavHost.flushChrome?.(); });
    await inspector.locator('input[data-keepout-restriction="track"]').waitFor();
    const drcBefore = await page.evaluate(() => WafflePCBDraw.keepoutViolations(WaffleNavHost.doc(), WaffleNavHost.defs()).filter(v => v.otherId === "ko-a").map(v => v.id).sort());
    assert.deepEqual(drcBefore, ["tr-a", "via-a"], "unrestricted keepout flags both track and via");

    // Keyboard focus + Space toggles Tracks off and preserves focus across inspector rebuild.
    await inspector.locator('input[data-keepout-restriction="track"]').focus();
    await page.keyboard.press("Space");
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().items.find(i => i.id === "ko-a").keepoutRestrictions), 29);
    assert.equal(await page.evaluate(() => document.activeElement?.dataset?.keepoutRestriction), "track", "keyboard focus stays on the toggled checkbox after inspector rebuild");
    const drcAfter = await page.evaluate(() => WafflePCBDraw.keepoutViolations(WaffleNavHost.doc(), WaffleNavHost.defs()).filter(v => v.otherId === "ko-a").map(v => v.id).sort());
    assert.deepEqual(drcAfter, ["via-a"], "unchecking Tracks clears track DRC violation while keeping via violation");

    // Undo / Redo round-trip.
    await page.evaluate(() => { WaffleNavHost.act("undo"); WaffleNavHost.flushChrome?.(); });
    assert.equal(await page.evaluate(() => "keepoutRestrictions" in WaffleNavHost.doc().items.find(i => i.id === "ko-a")), false, "Undo restores unrestricted keepout");
    assert.equal(await inspector.locator('input[data-keepout-restriction="track"]').isChecked(), true);
    await page.evaluate(() => { WaffleNavHost.act("redo"); WaffleNavHost.flushChrome?.(); });
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().items.find(i => i.id === "ko-a").keepoutRestrictions), 29, "Redo re-applies partial mask");
    assert.equal(await inspector.locator('input[data-keepout-restriction="track"]').isChecked(), false);

    // Legacy kind:"track" keepout single-select: shows 5 restrictions, no Net field, no Mask expansion.
    await page.evaluate(() => { WaffleNavHost.select(["ko-trk"]); WaffleNavHost.flushChrome?.(); });
    await inspector.locator('input[data-keepout-restriction="track"]').waitFor();
    assert.equal(await inspector.locator('input[aria-label="Net"]').count(), 0, "legacy track keepout has no Net field");
    assert.equal(await inspector.locator('input[data-keepout-restriction="track"]').isChecked(), true);
    assert.equal(await inspector.locator('input[data-keepout-restriction="copper"]').isChecked(), false);

    // 3. Multi-select mixed graphic (ko-b = 5: via|copper) + legacy track (ko-trk = 3: via|track).
    await page.evaluate(() => { WaffleNavHost.select(["ko-b", "ko-trk"]); WaffleNavHost.flushChrome?.(); });
    await inspector.locator('input[data-keepout-restriction="track"]').waitFor();
    assert.equal(await inspector.locator('input[aria-label="Net"]').count(), 0, "multi-select pure keepouts hide Net");
    const states = await inspector.evaluate(panel => Object.fromEntries(
      [...panel.querySelectorAll("input[data-keepout-restriction]")].map(b => [b.dataset.keepoutRestriction, {checked: b.checked, indeterminate: b.indeterminate}])
    ));
    assert.deepEqual(states.via, {checked: true, indeterminate: false});
    assert.deepEqual(states.track, {checked: false, indeterminate: true});
    assert.deepEqual(states.copper, {checked: false, indeterminate: true});
    assert.deepEqual(states.smdPad, {checked: false, indeterminate: false});
    assert.deepEqual(states.throughPad, {checked: false, indeterminate: false});

    // Click indeterminate Tracks -> enables Tracks on both while preserving ko-b's Copper bit!
    await inspector.locator('input[data-keepout-restriction="track"]').click();
    assert.deepEqual(await page.evaluate(() => ["ko-b", "ko-trk"].map(id => WaffleNavHost.doc().items.find(i => i.id === id).keepoutRestrictions)), [7, 3]);
    // Click checked Vias -> disables Vias on both (6 and 2), undo brings back [7, 3].
    await inspector.locator('input[data-keepout-restriction="via"]').click();
    assert.deepEqual(await page.evaluate(() => ["ko-b", "ko-trk"].map(id => WaffleNavHost.doc().items.find(i => i.id === id).keepoutRestrictions)), [6, 2]);
    await page.evaluate(() => WaffleNavHost.act("undo"));
    assert.deepEqual(await page.evaluate(() => ["ko-b", "ko-trk"].map(id => WaffleNavHost.doc().items.find(i => i.id === id).keepoutRestrictions)), [7, 3]);

    // 4. Footprint Editor: selecting an imported footprint keepout shape shows the 5 checkboxes.
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleLibrary");
      const h = WaffleNavHost, def = h.project().library.find(d => d.id === "fp-ko");
      WaffleFootprintEditor.open({
        def,
        project: h.project(),
        commit(next) { Object.assign(def, next); }
      });
    });
    const feDlg = page.locator("dialog.fe-dialog[open]");
    await feDlg.waitFor();
    // Click the keepout shape at (1, 0) inside the footprint editor canvas.
    const feBox = await feDlg.locator("canvas.fe-canvas").boundingBox();
    // Right-to-left crossing marquee across the right half selects the keepout shape ([0..2], [-1..1]) without touching pad 1 at (-2, 0).
    await page.mouse.move(feBox.x + feBox.width * 0.95, feBox.y + feBox.height * 0.25);
    await page.mouse.down();
    await page.mouse.move(feBox.x + feBox.width * 0.60, feBox.y + feBox.height * 0.75);
    await page.mouse.up();
    const feCuBox = feDlg.locator('.fe-props input[data-keepout-restriction="copper"]');
    await feCuBox.waitFor();
    assert.equal(await feDlg.locator(".fe-props input[data-keepout-restriction]").count(), 5, "Footprint Editor shows all 5 restriction checkboxes for keepout shapes");
    await feCuBox.uncheck();
    await feDlg.locator('button.lib-primary[data-variant="primary"]').click();
    await feDlg.waitFor({state: "detached"});
    assert.equal(await page.evaluate(() => WaffleNavHost.project().library.find(d => d.id === "fp-ko").footprint.shapes[0].keepoutRestrictions), 27,
      "Footprint Editor saves edited keepoutRestrictions");

    assert.deepEqual(errors, [], "no uncaught page errors");
    console.log("PASS browser keepout restrictions: placement, Tab dialog, single/multi-select indeterminate, DRC, undo/redo, layout, Footprint Editor");
  } finally {
    await page.close();
  }
}

if (require.main === module)
  require("../support/standalone-chromium.cjs")({channel: "chrome"}, keepoutRestrictions, error => { console.error(error); process.exitCode = 1; });
module.exports = keepoutRestrictions;
