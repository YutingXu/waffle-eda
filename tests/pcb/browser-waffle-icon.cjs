"use strict";
// Place > Waffle icon: the submenu arms an ordinary placement on the board editor only, one click places the
// mark as one undoable group, and the exposed-copper version passes DRC beside a pour and reaches the Gerbers.
// The logo creator, which shares the placement, names what is being placed.
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const URL = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;

module.exports = async function run(browser) {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  try {
    await page.addInitScript(() => {
      globalThis.ATRIUM_UNDO_VERIFY = "throw";
      localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.efficiency": "always", "general.startPage": "never"}}));
    });
    await page.goto(URL);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    await page.evaluate(async () => {
      await WaffleLazy.need(["WafflePolygonPour", "WaffleFabOutputs"]);
      const project = Waffle.project("Marks", []), d = project.documents.find(x => x.kind === "pcb");
      d.grid = 1;
      d.outline = [[0, 0], [60, 0], [60, 40], [0, 40]];
      await WaffleNavHost.openProject(project);
      await WaffleNavHost.selectDocument(d.id);
      const v = WaffleNavHost.view();
      v.restoreCamera({...v.camera(), cx: 30, cy: 20, scale: 12});
      WaffleNavHost.redraw();
    });
    const steps = () => page.evaluate(() => WaffleNavHost.undoSteps().history.length);
    const place = async (name, at) => {
      const before = await steps();
      await page.locator('.work-menu[data-menu="place"] > summary').click();
      await page.locator("#sub-place-waffle-icon > .submenu-trigger").click();
      await page.locator("#sub-place-waffle-icon").getByRole("menuitem", {name, exact: true}).click();
      await page.waitForFunction(() => /Click to place the mark\./.test(document.body.textContent));
      const [x, y] = await page.evaluate(p => {
        const h = WaffleNavHost, box = h.canvas().getBoundingClientRect(), s = h.view().worldToScreen(p);
        return [box.left + s[0], box.top + s[1]];
      }, at);
      await page.mouse.move(x, y);
      await page.mouse.click(x, y);
      await page.waitForFunction(n => WaffleNavHost.undoSteps().history.length === n + 1, before);
      await page.keyboard.press("Escape");
    };
    const board = () => page.evaluate(() => {
      const groups = {};
      for (const i of WaffleNavHost.doc().items.filter(i => i.kind === "graphic")) {
        const g = groups[i.groupId] ??= {layers: [], x: [], y: []};
        if (!g.layers.includes(i.layer)) g.layers.push(i.layer);
        for (const p of i.points) { g.x.push(p[0]); g.y.push(p[1]); }
      }
      return Object.values(groups).map(g => ({layers: g.layers, at: [g.x, g.y].map(v => (Math.min(...v) + Math.max(...v)) / 2)}));
    });

    // The logo creator arms the same placement with its own message, also on the session's first paste, which loads the paste module.
    await page.evaluate(() => WaffleNavHost.act("logo"));
    const dialog = page.locator("dialog[open]").filter({hasText: "Logo creator"});
    await dialog.locator('input[type="file"]').setInputFiles(path.join(__dirname, "../../app/brand/waffle-mark-coconut.svg"));
    await dialog.getByRole("button", {name: "Place", exact: true}).click();
    await page.waitForFunction(() => /Click to place the logo \(\d+ regions?/.test(document.body.textContent));
    await page.keyboard.press("Escape");

    await place("Icon", [10, 10]);
    await place("Typemark", [30, 10]);
    await place("Icon and typemark", [30, 30]);
    await place("Icon in exposed copper", [50, 10]);
    const marks = await board();
    assert.deepEqual(marks.map(m => m.layers), [["Silk"], ["Silk"], ["Silk"], ["Top", "Top mask"]]);
    marks.forEach((m, i) => [[10, 10], [30, 10], [30, 30], [50, 10]][i].forEach((v, k) =>
      assert.ok(Math.abs(m.at[k] - v) < .6, `mark ${i} lands under the cursor: ${m.at}`)));

    // A ground pour drawn round the copper icon keeps clear of it, DRC is clean, and the mark reaches the Gerbers.
    const checked = await page.evaluate(async () => {
      const H = WaffleNavHost, d = H.doc(), PP = WafflePolygonPour;
      H.edit(() => {
        d.items.push({id: "v", kind: "via", x: 6, y: 34, diameter: 1, drill: .5, layer: "Multi", net: "GND"},
          PP.make([[2, 2], [58, 2], [58, 38], [2, 38]], {id: "gnd", name: "GND", net: "GND", layer: "Top", pourIndex: 0}));
        PP.apply(d, H.defs(), {project: H.project()});
      });
      await WaffleLazy.need(WaffleLazy.forAction("drc", "pcb"));
      const result = await WaffleDRC.batch(d, H.defs(), WaffleRules.stored(d, H.project()), {project: H.project()});
      const files = WaffleFabOutputs.build(H.project(), d, {origin: "absolute"}).files;
      const regions = ext => files.find(f => f.name.endsWith(ext)).content.match(/G36\*/g)?.length || 0;
      return {pours: d.pcbDrawing.pours.filter(r => r.polygon === "gnd").length, complete: result.complete, copper: result.stats.copper,
        violations: result.violations.map(v => v.rule + ": " + v.message), regions: {GTL: regions(".GTL"), GTS: regions(".GTS"), GTO: regions(".GTO")}};
    });
    assert.equal(checked.pours, 1);
    assert.ok(checked.complete && checked.copper > 0);
    assert.deepEqual(checked.violations, []);
    // Copper has the pour as well as the mark's three slabs; the mask opens over the slabs alone.
    assert.ok(checked.regions.GTS === 3 && checked.regions.GTL > 3 && checked.regions.GTO > 3, JSON.stringify(checked.regions));

    // One undo for the pour and one for each mark.
    await page.evaluate(() => { for (let i = 0; i < 5; i++) WaffleNavHost.act("undo"); });
    assert.deepEqual(await page.evaluate(() => WaffleNavHost.doc().items), []);

    // The 3D view has nowhere to place them.
    await page.evaluate(() => WaffleNavHost.act("view-3d"));
    await page.waitForFunction(() => document.querySelector(".v3d-canvas"));
    for (const action of ["waffle-icon", "waffle-icon-copper", "logo"]) {
      await page.evaluate(a => { document.querySelector("#status").textContent = ""; WaffleNavHost.act(a); }, action);
      await page.waitForFunction(() => /Press 2 to return to the 2D layout/.test(document.body.textContent));
      assert.notEqual(await page.evaluate(() => WaffleNavHost.tool()), "paste", action + " stays unarmed in 3D");
    }
    await page.evaluate(() => WaffleNavHost.act("view-2d"));

    // The schematic editor's Place menu does not offer it.
    await page.evaluate(() => WaffleNavHost.selectDocument(WaffleNavHost.project().documents.find(d => d.kind === "schematic").id));
    await page.locator('.work-menu[data-menu="place"] > summary').click();
    await page.locator("#sub-place-generic").waitFor({state: "visible"});
    assert.equal(await page.locator("#sub-place-waffle-icon").isVisible(), false);
    assert.deepEqual(errors, []);
    console.log("PASS browser-waffle-icon: four marks placed from the menu, pour clearance, DRC, Gerbers, undo, 3D refusal, logo message");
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
