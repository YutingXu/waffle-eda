"use strict";
// More board edits that declare what they change, each run with strict journal verification, then undone
// and redone (tests/support/declared-edits.cjs): the layer stack, board regions and bends, via stacks and
// templates, back-drills, the HDI build-up, placement tools, the thermal setup, MCAD exchange and panels.
// Each section starts from the small project of the helper.
const assert = require("node:assert/strict");
const {open, step} = require("../support/declared-edits.cjs");

const screen = (page, p) => page.evaluate(p => { const h = WaffleNavHost, r = h.canvas().getBoundingClientRect(), a = h.view().worldToScreen(p); return [r.left + a[0], r.top + a[1]]; }, p);
async function click(page, p) { const [x, y] = await screen(page, p); await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.up(); }
async function drag(page, a, b) { await page.mouse.move(...await screen(page, a)); await page.mouse.down(); await page.mouse.move(...await screen(page, b), {steps: 4}); await page.mouse.up(); }
const act = (page, a) => page.evaluate(a => WaffleNavHost.act(a), a);
const select = (page, ids) => page.evaluate(ids => WaffleNavHost.select(ids), ids);
const escape = async page => { await page.keyboard.press("Escape"); await page.keyboard.press("Escape"); };
// Polygon pours on net A1 (the net of a pad, a track and a via of the helper's board), poured.
const pours = (page, list) => page.evaluate(async list => {
  await WaffleLazy.need(["WafflePolygonPour"]);
  const PP = WafflePolygonPour, h = WaffleNavHost, d = h.doc();
  h.edit(() => {
    for (const [name, points, extra] of list) d.items.push(PP.make(points, {net: "A1", layer: "Top", name, ...extra}));
    PP.apply(d, h.defs(), {project: h.project()});
  }, "Set up pours");
  return Object.fromEntries(d.items.filter(i => i.kind === "polygon").map(i => [i.name, i.id]));
}, list);
// Runs an action that edits later (after a module loads, or a pick) and waits for its undo step.
async function recorded(page, run) {
  const was = await page.evaluate(() => WaffleNavHost.undoSteps().history.length);
  await run();
  await page.waitForFunction(was => WaffleNavHost.undoSteps().history.length > was, was);
}
// A tool that takes clicks is loaded before its action runs, so the clicks do not race the loader.
const need = (page, names) => page.evaluate(names => WaffleLazy.need([...names, "WaffleCanvasInput"]), names);
const rect = (x0, y0, x1, y1) => [[x0, y0], [x1, y0], [x1, y1], [x0, y1]];

const sections = {
  // Board planning: a split line makes two board regions, a bend line a bend, an outline a stiffener. All live in the layer stack.
  async rigidFlex(page) {
    await need(page, ["WafflePCBDrawUI", "WaffleRigidFlex"]);
    await step(page, "split a board region", async () => { await act(page, "split-region"); await click(page, [20, -2]); await click(page, [20, 32]); await page.keyboard.press("Enter"); await page.waitForFunction(() => WaffleNavHost.doc().stackup?.regions?.length === 2); });
    await step(page, "add a bend line", async () => { await act(page, "add-bend-line"); await click(page, [30, -2]); await click(page, [30, 32]); await page.waitForFunction(() => WaffleNavHost.doc().stackup?.bends?.length === 1); });
    await step(page, "add a stiffener", async () => { await act(page, "add-stiffener"); for (const p of [[22, 5], [28, 5], [28, 15]]) await click(page, p); await page.keyboard.press("Enter"); await page.waitForFunction(() => WaffleNavHost.doc().stackup?.stiffeners?.length === 1); });
  },

  // The Layer Stack Manager: a thickness (the stack alone), then the copper layers in the other order
  // (every object, footprint and pour that names a layer).
  async stackup(page) {
    const dialog = page.locator("dialog.stk-dialog[open]");
    await act(page, "stackup");
    await dialog.getByLabel("Selected thickness in mm").fill("0.07");
    await dialog.getByLabel("Selected thickness in mm").press("Tab");
    await step(page, "change a layer thickness", () => dialog.getByRole("button", {name: "Save stackup"}).click());
    await pours(page, [["On top", rect(1, 1, 18, 14)]]);
    await act(page, "stackup");
    const down = dialog.getByRole("button", {name: "Move the selected layer down"});
    await down.click(); await down.click();
    await dialog.locator("tbody tr", {hasText: "Dielectric 1"}).click();
    await down.click();
    const moved = await step(page, "swap the copper layers", () => dialog.getByRole("button", {name: "Save stackup"}).click());
    const layers = j => JSON.parse(j).documents[1].items.filter(i => i.kind === "track").map(i => i.layer).join();
    assert.notEqual(layers(moved.after.json), layers(moved.before.json), "the tracks changed layer");
  },

  // On a four-layer board: back-drills from the stub report, a via's stack, via templates and the HDI build-up.
  async viaStacks(page) {
    const stack = page.locator("dialog.stk-dialog[open]");
    await act(page, "stackup");
    await stack.getByRole("button", {name: "Presets"}).click();
    await page.getByRole("menuitem", {name: /^4 layers/}).click();
    await stack.getByRole("button", {name: "Save stackup"}).click();
    await page.evaluate(() => { const h = WaffleNavHost, d = h.doc(), v = d.items.find(i => i.id === "viaA1"); h.edit(() => { d.items.push({id: "inner", kind: "track", net: "A1", layer: "Inner 1", width: .25, points: [[v.x, v.y], [v.x, v.y + 5]]}); }, "Set up"); });

    const stubs = page.locator("dialog.vstub-dialog[open]");
    await act(page, "via-stubs");
    await step(page, "back-drill one via", () => stubs.getByLabel("Back-drill via 1 on A1").check());
    await stubs.getByLabel("Back-drill via 1 on A1").uncheck();
    await step(page, "back-drill every flagged via", () => stubs.getByRole("button", {name: "Back-drill all flagged"}).click());
    await stubs.getByRole("button", {name: "Close"}).click();

    const via = page.locator("dialog.vs-dialog[open]");
    await select(page, ["viaA1", "viaB1"]);
    await act(page, "viaStack");
    await via.getByRole("textbox", {name: "Drill"}).fill("0.35"); await via.getByRole("textbox", {name: "Drill"}).press("Tab");
    await step(page, "apply a via stack", () => via.getByRole("button", {name: "Apply"}).click());
    await act(page, "viaStack");
    await via.getByRole("button", {name: "Save as template…"}).click();
    const naming = page.getByRole("dialog", {name: "Template name", exact: true});
    await naming.getByRole("textbox", {name: "Template name"}).fill("Mine");
    await step(page, "save a via as a template", () => naming.getByRole("button", {name: "Save", exact: true}).click());
    await via.getByRole("button", {name: "Cancel"}).click();
    await act(page, "viaTemplates");
    await via.getByRole("button", {name: "New template"}).click();
    await step(page, "save the via templates", () => via.getByRole("button", {name: "Save", exact: true}).click());
    await page.evaluate(() => document.querySelectorAll("dialog.vs-dialog[open]").forEach(d => d.close()));
    await select(page, ["viaA1", "viaB1"]);
    await act(page, "viaTemplates");
    await step(page, "apply a template to the selected vias", () => via.getByRole("button", {name: "Apply to 2 selected vias"}).click());
    await page.evaluate(() => document.querySelectorAll("dialog.vs-dialog[open]").forEach(d => d.close()));

    const hdi = page.locator("dialog.hdi-dialog[open]");
    await act(page, "hdi-setup");
    await hdi.getByLabel("Construction", {exact: true}).selectOption({index: 1});
    await hdi.getByLabel("Add layer pairs and HDI vias rules if missing").uncheck();
    await step(page, "set an HDI build-up", () => hdi.getByRole("button", {name: "Apply"}).click());
    await act(page, "hdi-setup");
    await hdi.getByLabel("Construction", {exact: true}).selectOption({index: 2});
    await hdi.getByLabel("Add layer pairs and HDI vias rules if missing").check();
    await step(page, "set an HDI build-up with its rules", () => hdi.getByRole("button", {name: "Apply"}).click());
  },

  // Placement: arrange, designators, an Auto Place proposal, planned power planes and support components
  // (a decoupling capacitor put behind its pin, with a ground via, and its role set by hand).
  async placement(page) {
    await page.evaluate(() => {
      const h = WaffleNavHost, d = h.doc();
      h.edit(() => {
        d.items.push({id: "u1", kind: "part", ref: "U1", def: "std-opamp", value: "OPA", x: 30, y: 8, angle: 0, layer: "Top", pinNets: {1: "OUT", 2: "GND", 5: "VCC"}},
          {id: "c1", kind: "part", ref: "C1", def: "std-c", value: "100n", x: 5, y: 25, angle: 0, layer: "Top", pinNets: {1: "VCC", 2: "GND"}});
      }, "Set up");
    });
    await select(page, ["br", "br2"]);
    await step(page, "arrange components in the board", () => recorded(page, () => act(page, "arrange-board")));
    await select(page, ["br", "br2"]);
    await step(page, "place designators", () => recorded(page, () => act(page, "designators-place")));

    const dialog = page.locator("dialog.autoplace-dialog[open]");
    await act(page, "autoplace-proposal");
    await dialog.getByRole("button", {name: "Compute"}).click();
    await dialog.locator("input[type=checkbox]").nth(1).waitFor();
    await step(page, "apply an Auto Place proposal", () => dialog.getByRole("button", {name: "Apply selected"}).click());
    await act(page, "plan-power-planes");
    const planes = await step(page, "create planned power planes", () => dialog.getByRole("button", {name: "Create pours"}).click());
    assert.ok(JSON.parse(planes.after.json).documents[1].pcbDrawing?.pours?.length, "the new pours hold copper");

    await select(page, ["c1"]);
    await act(page, "place-decoupling");
    const card = page.locator(".spc-card");
    await step(page, "set a support placement preference", () => card.getByLabel("Side").selectOption("opposite"));
    await select(page, ["c1"]);
    await act(page, "place-decoupling");
    await card.getByLabel("Add ground vias").check();
    const placed = await step(page, "place a decoupling capacitor", () => card.getByRole("button", {name: /^Place \d/}).click());
    const after = JSON.parse(placed.after.json).documents[1].items, before = JSON.parse(placed.before.json).documents[1].items;
    assert.equal(after.find(i => i.id === "c1").layer, "Bottom", "the capacitor went behind its pin");
    assert.equal(after.length, before.length + 1, "a ground via was added");
    // The step before ended with a redo, which leaves its pours to refill: that copper must not land inside this step.
    await page.waitForFunction(() => { const h = WaffleNavHost; return !WafflePolygonPour.stale(h.doc(), h.defs()).length; });
    await select(page, ["c1"]);
    await step(page, "set a placement role by hand", () => page.locator("#inspector .spc-section select").first().selectOption("none"));
  },

  // The thermal setup is stored with the board when the tool closes.
  async thermal(page) {
    await act(page, "thermal-map");
    const tool = page.locator(".thermal-dialog"), ambient = tool.getByLabel("Ambient temperature (°C)");
    await ambient.fill("40"); await ambient.press("Tab");
    await step(page, "store the thermal setup", () => page.evaluate(() => WaffleToolSurface.get("thermal").close()));
  },

  // MCAD exchange: proposals received, rejected and accepted (a part moved to the other side, the outline,
  // holes and keep-outs added, changed and removed), the IDX baseline and an enclosure.
  async mcad(page) {
    await page.evaluate(() => WaffleLazy.need(["WaffleMCADPanel", "WaffleMCAD"]));
    const hole = {system: "CAD", number: "H1"}, rib = {system: "CAD", number: "K1"};
    const receive = design => step(page, "receive MCAD changes", () => page.evaluate(d => { WaffleMCADPanel.receive(d, "from-mcad.idx", "idx"); }, design));
    const panel = page.locator(".panel-mcad"), row = text => panel.locator(".mcad-row", {hasText: text});
    // A row's Accept and Reject show on hover and take no pointer while hidden: hover the row, then press.
    const decide = async (text, name) => { await row(text).hover(); await row(text).getByRole("button", {name, exact: true}).click(); };
    await receive({kind: "baseline", source: "idx", parts: [{ref: "R1", x: 12, y: 11, angle: 90, side: "Bottom"}, {ref: "R2", x: 28, y: 21, angle: 0, side: "Top"}],
      board: {outline: [[0, 0], [42, 0], [42, 30], [0, 30]]}, holes: [{ident: hole, x: 5, y: 5, d: 3, plated: false}],
      keepouts: [{ident: rib, points: [[30, 2], [35, 2], [35, 6]], kind: "component", z1: 3}]});
    await step(page, "reject an MCAD change", () => recorded(page, () => decide("R2 moved", "Reject")));
    const flipped = await step(page, "accept an MCAD change", () => recorded(page, () => decide("R1 moved", "Accept")));
    assert.equal(JSON.parse(flipped.after.json).documents[1].items.find(i => i.id === "br").layer, "Bottom", "the part changed side");
    await step(page, "accept every MCAD change", () => panel.getByRole("button", {name: "Accept all"}).click());
    await receive({kind: "changes", source: "idx", holes: [{ident: hole, x: 6, y: 5, d: 3.2, plated: false}], keepouts: [{ident: rib, points: [[30, 2], [36, 2], [36, 7]], kind: "component", z1: 4}]});
    const count = r => [r.before, r.after].map(x => JSON.parse(x.json).documents[1].items.length);
    const changed = await step(page, "accept a changed hole and keep-out", () => panel.getByRole("button", {name: "Accept all"}).click());
    assert.equal(count(changed)[1], count(changed)[0], "the hole and the keep-out changed in place");
    await receive({kind: "changes", source: "idx", removed: [hole, rib]});
    const removed = await step(page, "accept a removed hole and keep-out", () => panel.getByRole("button", {name: "Accept all"}).click());
    assert.equal(count(removed)[1], count(removed)[0] - 2, "the hole and the keep-out went");
    await receive({kind: "changes", source: "idx", parts: [{ref: "R2", x: 27, y: 19, angle: 0, side: "Top"}]});
    await step(page, "reject every MCAD change", () => panel.getByRole("button", {name: "Reject all"}).click());

    // The IDX baseline is kept with the board once its file is saved.
    await step(page, "export an IDX baseline", () => recorded(page, () => act(page, "export-idx-baseline")), {sent: true});
    await page.evaluate(() => { const h = WaffleNavHost, d = h.doc(); h.edit(() => { d.items.find(i => i.id === "br2").x += 1; }, "Set up"); });
    await step(page, "export IDX changes", () => recorded(page, () => act(page, "export-idx-changes")), {sent: true});

    // An enclosure: read from STEP, then placed.
    await step(page, "import an enclosure", () => recorded(page, () => page.evaluate(async () => {
      await WaffleLazy.need(["WaffleSTEP", "WaffleMCADStep"]);
      const S = WaffleSTEP, edge = (a, b) => ({a, b}), box = [[-3, -33], [45, -33], [45, 3], [-3, 3]];
      const model = S.model({name: "Tray", documents: [{id: "e", kind: "pcb", name: "Tray", grid: 1, outline: [[0, 0], [1, 0], [1, 1]], items: [], notes: []}], library: []}, "e", {components: false});
      model.name = "Tray"; model.parts = []; model.layers = [];
      model.board.bodies = [{name: "Lid", prism: {loops: [box.map((p, i) => edge(p, box[(i + 1) % 4]))], z0: 10, z1: 11}}];
      const file = {name: "tray.step", bytes: new TextEncoder().encode(S.step(model, {deterministic: true}))};
      const result = await (await WaffleLazy.need("WaffleTranslatorClient")).import([file], {translator: "step"});
      WaffleMCADPanel.adoptTranslation(result, [file]);
    })));
    await step(page, "place the enclosure", () => recorded(page, async () => { const z = panel.getByLabel("Z", {exact: true}); await z.fill("2"); await z.press("Tab"); }));
  },

  // Panelize: a panel document made from the board, renamed, and its parameters changed.
  async panel(page) {
    await step(page, "create a panel", () => recorded(page, () => act(page, "panelize")));
    await act(page, "panelize");
    const tool = page.locator(".panel-dialog");
    await step(page, "rename a panel", async () => {
      const name = tool.getByRole("textbox", {name:"Panel name"});
      if (!await name.isVisible()) await tool.getByText("Panel name", {exact:true}).click();
      await name.fill("Six up"); await name.press("Tab");
    });
    await step(page, "set the panel rows", async () => { const rows = tool.getByLabel("Rows", {exact: true}); await rows.fill("3"); await rows.press("Tab"); });
  },
};

async function test(browser) {
  for (const [name, run] of Object.entries(sections)) {
    const page = await open(browser);
    try { await run(page); }
    catch (e) { e.message = name + ": " + e.message; throw e; }
    finally { await page.close(); }
  }
}
test.sections = sections;
module.exports = test;
if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})})
    .then(async browser => { try { await test(browser); console.log("ok - declared board edits, part 2"); } finally { await browser.close(); } })
    .catch(e => { console.error(e); process.exit(1); });
}
