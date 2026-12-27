"use strict";
// Board edits that declare what they change, each run with strict journal verification, then undone
// and redone (tests/support/declared-edits.cjs): layer sets, rooms, polygon pour operations, the board
// shape tools and dialog, via fences, teardrops, unions and pin swap. Each section starts from the
// small project of the helper.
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
  // Layer sets: save the layers shown, rename the set, delete it.
  async layerSets(page) {
    await act(page, "layer-sets");
    const sets = page.getByRole("dialog", {name: "Layer sets"});
    // A set is named in place on its row: the + adds one, the row's menu renames or deletes it.
    const name = async (label, text) => { const field = sets.getByLabel(label); await field.fill(text); await field.press("Enter"); };
    const menu = async (set, command) => { await sets.getByRole("option", {name: set}).click({button: "right"}); await page.getByRole("menuitem", {name: command}).click(); };
    await step(page, "save a layer set", async () => { await sets.getByRole("button", {name: "Save the layers shown now"}).click(); await name("Name for the layers shown now", "Mine"); });
    await step(page, "rename a layer set", async () => { await menu(/^Mine/, "Rename…"); await name("Layer set name", "Yours"); });
    await step(page, "delete a layer set", () => menu(/^Yours/, "Delete"));
    await sets.getByRole("button", {name: "Close"}).click();
  },

  // Rooms: the placement tool, then fit, lock, move (with the part and the pour inside) and delete.
  async rooms(page) {
    await need(page, ["WafflePCBDrawUI", "WaffleRooms"]);
    await pours(page, [["In the room", rect(7, 7, 13, 13)]]);
    await act(page, "room-rect");
    await step(page, "place a room", async () => { await click(page, [5, 5]); await click(page, [20, 25]); });
    await escape(page);
    await step(page, "fit rooms", () => act(page, "rooms-fit"));
    await step(page, "lock rooms", () => act(page, "rooms-lock"));
    await act(page, "rooms-lock");
    await page.evaluate(() => { const h = WaffleNavHost, d = h.doc(); h.edit(() => { d.rooms[0].points = [[4, 4], [16, 4], [16, 16], [4, 16]]; }, "Set up"); });
    const moved = await step(page, "move a room", async () => { await act(page, "room-move"); await click(page, [10, 10]); await click(page, [14, 11]); });
    assert.notEqual(JSON.parse(moved.after.json).documents[1].items.find(i => i.name === "In the room").points[0][0], 7, "the pour moved with its room");
    await act(page, "room-edit-vertices");
    await click(page, [14, 11]);
    const corner = await page.evaluate(() => WaffleNavHost.doc().rooms[0].points[0]);
    await step(page, "move a room vertex", () => drag(page, corner, [corner[0] - 2, corner[1] - 2]));
    await escape(page);
    await step(page, "delete a room", async () => { await act(page, "room-delete"); await click(page, [14, 11]); });
  },

  // Polygon pours: combine, subtract and slice (pcb-draw.js), each refilling the pours it affects.
  async polygons(page) {
    await need(page, ["WafflePCBDrawUI", "WafflePCBEdit", "WaffleRules"]);
    const ids = await pours(page, [["P1", rect(1, 1, 18, 14)], ["P2", rect(15, 3, 30, 12)], ["P3", rect(2, 18, 38, 28)], ["P4", rect(20, 22, 30, 35)]]);
    await select(page, [ids.P1, ids.P2]);
    await step(page, "combine polygons", () => act(page, "polygon-combine"));
    await select(page, [ids.P3, ids.P4]);
    await step(page, "subtract polygons", () => act(page, "polygon-subtract"));
    await select(page, [ids.P3]);
    await step(page, "slice a polygon", async () => { await act(page, "polygon-slice"); await click(page, [10, 16]); await click(page, [10, 30]); await page.keyboard.press("Enter"); });
  },

  // A pour cutout: drawn inside a pour, reshaped by a vertex, moved to another layer in Properties.
  async pourCutout(page) {
    await need(page, ["WafflePCBDrawUI"]);
    const ids = await pours(page, [["P1", rect(1, 1, 18, 14)]]);
    await act(page, "pcb-pour-cutout");
    await step(page, "place a pour cutout", async () => { await click(page, [3, 11]); await click(page, [6, 11]); await click(page, [6, 13]); await page.keyboard.press("Enter"); });
    await escape(page);
    const cut = await page.evaluate(() => WaffleNavHost.doc().items.find(i => i.cutout).id);
    await select(page, [cut]);
    await step(page, "move a cutout vertex", () => drag(page, [6, 13], [8, 13]));
    await select(page, [ids.P1]);
    await step(page, "move a pour vertex", () => drag(page, [18, 14], [19, 15]));
    await select(page, [cut]);
    await step(page, "move a cutout to another layer", () => page.locator("#inspector select[aria-label=Layer]").selectOption("Bottom"));
  },

  // The board shape: the Board Shape section of Properties, the cutout tool and the vertex tool.
  async boardShape(page) {
    await need(page, ["WafflePCBDrawUI", "WaffleBoardShapeEditing"]);
    const shape = page.locator("#inspector .bsh-section");
    const openShape = async () => { await select(page, []); if (!await shape.getByLabel("Width (mm)").isVisible()) await page.locator("#inspector").getByText("Board shape", {exact: true}).click(); };
    await step(page, "resize the board", async () => { await openShape(); const f = shape.getByLabel("Width (mm)"); await f.fill("44"); await f.press("Enter"); await page.waitForFunction(() => WaffleNavHost.doc().outline.some(p => p[0] === 44)); });
    await step(page, "set the board origin", async () => { await openShape(); await shape.getByRole("button", {name: "Centre"}).click(); });
    await step(page, "clear the board origin", async () => { await openShape(); await shape.getByRole("button", {name: "Clear"}).click(); });
    await act(page, "board-cutout-rect");
    await step(page, "place a board cutout", async () => { await click(page, [30, 22]); await click(page, [36, 27]); });
    await escape(page);
    await step(page, "delete a cutout in Properties", async () => { await openShape(); await shape.getByRole("listitem").filter({hasText: "Cutout 1"}).hover(); await shape.getByRole("button", {name: "Delete cutout 1"}).click(); });
    await act(page, "board-edit-vertices");
    await step(page, "move a board vertex", () => drag(page, [44, 30], [45, 31]));
    await act(page, "board-edit-vertices");
    await step(page, "delete a board vertex", async () => { await page.mouse.move(...await screen(page, [2, 2])); await page.mouse.move(...await screen(page, [0, 0]), {steps: 3}); await page.keyboard.press("Delete"); });
    await escape(page);
  },

  // Drafts share the board ID, but each open tool owns the draft it can edit.
  async draftTools(page) {
    await page.evaluate(async () => {
      const [R] = await WaffleLazy.need(["WaffleRevisionsUI", "WaffleLibrary", "WaffleUIKit", "WaffleDocViews"]);
      await R.newFrom({}, null);
      await R.newFrom({}, null);
      await R.switchDraft({}, "A");
      await R.switchDraft({}, "B");
    });
    await act(page, "eco");
    await page.locator(".eco-dialog").waitFor();
    await act(page, "via-fence");
    await page.locator(".via-fence-panel").waitFor();
    await act(page, "board-wizard");
    const tool = page.locator(".bsh-dialog"), create = tool.getByRole("button", {name:"Create board"});
    await create.waitFor();
    const active = () => page.evaluate(() => ["board-shape", "via-fence", "eco"].filter(id => WaffleToolSurface.get(id)));
    await page.evaluate(() => { WaffleNavHost.selectDocument("sheet"); WaffleNavHost.selectDocument("board"); });
    assert.deepEqual(await active(), ["board-shape", "via-fence", "eco"], "ordinary navigation keeps the tools");
    assert.equal(await page.evaluate(async () => (await WaffleRevisionsUI.switchDraft({}, "A"))?.letter), "A");
    assert.deepEqual(await active(), [], "the old tools close on a draft switch");
    await act(page, "board-wizard");
    await create.waitFor();
    await tool.locator("input[type=checkbox]").check();
    const made = await step(page, "create board after switching drafts", () => create.click());
    assert.ok(JSON.parse(made.after.json).documents[1].items.length > JSON.parse(made.before.json).documents[1].items.length);
  },

  // The Board Shape tool: cutouts (add, resize, round, delete), the wizard and Define from selection.
  async boardShapeTool(page) {
    const tool = page.locator(".bsh-dialog"), field = async (label, value) => { const f = tool.getByLabel(label); await f.fill(value); await f.press("Enter"); };
    const cutouts = () => page.evaluate(() => JSON.stringify(WaffleNavHost.doc().boardShape?.cutouts || []));
    await act(page, "board-cutouts");
    await field("Width (mm)", "6"); await field("Height (mm)", "4"); await field("Lower-left X (mm)", "5"); await field("Lower-left Y (mm)", "5");
    await step(page, "add a cutout in Board Shape", () => tool.getByRole("button", {name: "Add cutout", exact: true}).click());
    const pick = () => tool.getByRole("listbox", {name: "Existing board cutouts"}).getByText("Cutout 1 · ").click();
    await pick();
    await step(page, "resize a cutout", async () => { const was = await cutouts(); await field("Width (mm)", "8"); await page.waitForFunction(was => JSON.stringify(WaffleNavHost.doc().boardShape?.cutouts || []) !== was, was); });
    await pick();
    await field("Cutout corner size (mm)", "1");
    await step(page, "round a cutout's corners", () => tool.getByRole("button", {name: "Round corners"}).click());
    await step(page, "delete a cutout in Board Shape", () => tool.getByRole("button", {name: "Delete cutout 1"}).click());
    await act(page, "board-wizard");
    await tool.getByRole("button", {name: "Create board"}).waitFor();
    await tool.locator("input[type=checkbox]").check();
    const made = await step(page, "create a board in the wizard", () => tool.getByRole("button", {name: "Create board"}).click());
    assert.ok(JSON.parse(made.after.json).documents[1].items.length > JSON.parse(made.before.json).documents[1].items.length, "the wizard added mounting holes");
    await page.evaluate(() => {
      const h = WaffleNavHost, d = h.doc(), lines = [[[2, 2], [30, 2]], [[30, 2], [30, 20]], [[30, 20], [2, 20]], [[2, 20], [2, 2]]];
      h.edit(() => { lines.forEach(([a, b], k) => d.items.push({id: "line" + k, kind: "graphic", layer: "Mechanical", width: .1, points: [a, b]})); }, "Set up");
      h.select(lines.map((_, k) => "line" + k));
    });
    await act(page, "board-shape");
    await step(page, "define the board from selected lines", () => tool.getByRole("button", {name: "Define board shape"}).click());
    // Import DXF: a closed outline as the board shape, then the same drawing as graphics.
    const square = [[0, 0], [24, 0], [24, 12], [0, 12]], pairs = [0, "SECTION", 2, "ENTITIES"];
    square.forEach(([x, y], i) => { const [a, b] = square[(i + 1) % 4]; pairs.push(0, "LINE", 8, "EDGE", 10, x, 20, y, 11, a, 21, b); });
    pairs.push(0, "ENDSEC", 0, "EOF");
    const importDXF = async as => {
      await act(page, "import-dxf");
      const [chooser] = await Promise.all([page.waitForEvent("filechooser"), tool.getByRole("button", {name: "Open file…"}).click()]);
      await chooser.setFiles({name: "square.dxf", mimeType: "application/dxf", buffer: Buffer.from(pairs.join("\n") + "\n")});
      await tool.getByLabel("Import as", {exact: true}).selectOption(as);
      await recorded(page, () => tool.getByRole("button", {name: "Import", exact: true}).click());
    };
    await step(page, "import a board shape from DXF", () => importDXF("shape"));
    await step(page, "import DXF graphics", () => importDXF("graphics"));
  },

  // Via fences along a track through a pour: place from the panel, regenerate and remove from its list,
  // by command and from the fence's Properties.
  async viaFence(page) {
    await page.evaluate(() => { const h = WaffleNavHost, d = h.doc(); h.edit(() => { d.items.push({id: "long", kind: "track", net: "SIG", layer: "Top", width: .25, points: [[5, 24], [35, 24]]}); }, "Set up"); });
    await pours(page, [["Under the fence", rect(1, 19, 39, 29)]]);
    await select(page, ["long"]);
    await act(page, "fence-selected");
    const panel = page.locator(".via-fence-panel"), place = panel.getByRole("button", {name: /^Place \d+ vias$/});
    await place.waitFor();
    await step(page, "place a via fence", () => place.click());
    await select(page, []);
    await act(page, "via-fence");
    // A fence's commands show on its row's hover, as every row's do.
    await step(page, "regenerate a fence from the list", async () => { await panel.locator(".vf-table tbody tr").first().hover(); await panel.getByRole("button", {name: "Regenerate"}).first().click(); });
    await step(page, "remove a fence from the list", () => panel.getByRole("button", {name: "Remove", exact: true}).first().click());
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await step(page, "regenerate every fence", () => act(page, "fence-regenerate"));
    const fence = () => page.evaluate(() => { const h = WaffleNavHost, d = h.doc(), id = d.viaFences[0].id; return {id, vias: d.items.filter(i => WaffleViaFence.fenceOfItem(i) === id).map(i => i.id)}; });
    // A selected fence (all its vias) shows the fence's Properties; its buttons and the command act on it.
    const properties = async () => {
      const f = await fence();
      await page.evaluate(vias => { const h = WaffleNavHost; h.select(vias); h.flushChrome?.(); }, f.vias);
      return page.locator("#inspector .vf-inspect");
    };
    await step(page, "regenerate a fence in Properties", async () => (await properties()).getByRole("button", {name: "Regenerate"}).click());
    await step(page, "remove a fence in Properties", async () => (await properties()).getByRole("button", {name: "Remove fence"}).click());
    await page.evaluate(() => WaffleNavHost.act("undo"));
    const via = (await fence()).vias[0];
    await step(page, "remove the selected fence", async () => {
      await page.evaluate(via => { WaffleNavHost.select([via]); }, via);
      await act(page, "fence-remove");
    });
  },

  // Teardrops (added, then removed) and unions (made, grown, broken).
  async teardropsAndUnions(page) {
    const dialog = page.locator("dialog.teardrop-dialog[open]");
    await act(page, "teardrops");
    const added = await step(page, "add teardrops", () => dialog.getByRole("button", {name: "Add", exact: true}).click());
    assert.ok(JSON.parse(added.after.json).documents[1].items.length > JSON.parse(added.before.json).documents[1].items.length, "teardrops were added");
    await act(page, "teardrops");
    await step(page, "remove teardrops", () => dialog.getByRole("button", {name: "Remove", exact: true}).click());
    await select(page, ["trackA1", "viaA1"]);
    await step(page, "make a union", () => act(page, "union-create"));
    await select(page, ["trackA1", "viaA1", "trackB1"]);
    await step(page, "add to a union", () => act(page, "union-add"));
    await step(page, "break a union", () => act(page, "union-break"));
  },

  // Drawn objects: a free pad placed with its tool, then edited in Properties.
  async drawnObjects(page) {
    await need(page, ["WafflePCBDrawUI"]);
    await act(page, "pcb-pad");
    const placed = await step(page, "place a pad", () => click(page, [30, 15]));
    await escape(page);
    const pad = JSON.parse(placed.after.json).documents[1].items.at(-1).id;
    await select(page, [pad]);
    await step(page, "change a pad's shape in Properties", () => page.locator("#inspector select[aria-label=Shape]").selectOption("rect"));
  },

  // Pin swap on a board in sync with its schematic: the pad nets swap, a track to another pad of the old
  // net is unrouted, a stub follows its pad to the new net, and the sheet is re-wired.
  async pinSwap(page) {
    const part = await page.evaluate(async () => {
      await WaffleLazy.need(["WafflePinSwap", "WaffleECO"]);
      const h = WaffleNavHost, p = h.project(), def = p.library.find(d => d.id === "std-r"), [s, b] = p.documents;
      h.edit(() => {
        for (const pin of def.symbol.pins) pin.swapGroup = "A";
        const at = id => Waffle.pins(s.items.find(i => i.id === id), def, "schematic").map(x => x.at), [p1, p2] = at("R1"), [q1] = at("R2");
        s.items = s.items.filter(i => i.kind === "part");
        s.items.push({id: "l1", kind: "netlabel", x: p1[0], y: p1[1], text: "NA"}, {id: "l2", kind: "netlabel", x: p2[0], y: p2[1], text: "NB"}, {id: "l3", kind: "netlabel", x: q1[0], y: q1[1], text: "NA"});
        b.items = [];
        WaffleECO.update(p, {direction: "pcb", board: b.id});
        const pads = ref => { const i = b.items.find(i => i.ref === ref); return Waffle.pins(i, p.library.find(d => d.id === i.def), "pcb").map(x => x.at); }, [a1, a2] = pads("R1"), [c1] = pads("R2");
        b.items.push({id: "link", kind: "track", net: "NA", layer: "Top", width: .25, points: [a1, c1]}, {id: "stub", kind: "track", net: "NB", layer: "Top", width: .25, points: [a2, [a2[0] + 3, a2[1] - 3]]});
      }, "Set up");
      return b.items.find(i => i.ref === "R1").id;
    });
    const swapped = await step(page, "swap pins", () => page.evaluate(id => WafflePinSwap.swapNow(id, "1", "2"), part));
    const [sheet, board] = JSON.parse(swapped.after.json).documents;
    assert.deepEqual(board.items.find(i => i.id === part).pinNets, {1: "NB", 2: "NA"}, "the pad nets swapped");
    assert.ok(!board.items.some(i => i.id === "link"), "the track to the other pad of the old net was unrouted");
    assert.equal(board.items.find(i => i.id === "stub").net, "NA", "the stub on the pad was re-netted");
    assert.notEqual(JSON.stringify(sheet), JSON.stringify(JSON.parse(swapped.before.json).documents[0]), "the swap was written back to the sheet");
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
    .then(async browser => { try { await test(browser); console.log("ok - declared board edits"); } finally { await browser.close(); } })
    .catch(e => { console.error(e); process.exit(1); });
}
