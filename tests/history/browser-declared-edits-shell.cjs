"use strict";
// Edits made from the editor shell (document settings, clipboard, wire tools, the context menu, the
// navigation panels, the palette, preferences, extensions and scripts, releases and revisions) that
// declare what they change. Each runs with strict journal verification, then is undone and redone
// (tests/support/declared-edits.cjs).
const assert = require("node:assert/strict");
const {open, step: checked, state, idle} = require("../support/declared-edits.cjs");
// DECLARED_EDITS_TRACE=1 prints each step as it starts.
const step = (page, label, ...rest) => { if (process.env.DECLARED_EDITS_TRACE) console.log("  " + label); return checked(page, label, ...rest); };

const act = (page, name) => page.evaluate(name => WaffleNavHost.act(name), name);
const show = (page, id) => page.evaluate(id => { const h = WaffleNavHost; h.selectDocument(id); h.setTool("select"); h.select([]); h.view().fit(h.doc(), h.defs()); h.redraw(); h.flushChrome?.(); }, id);
const select = (page, ids) => page.evaluate(ids => { WaffleNavHost.select(ids); WaffleNavHost.flushChrome?.(); }, ids);
const screen = (page, point) => page.evaluate(p => { const h = WaffleNavHost, r = h.canvas().getBoundingClientRect(), a = h.view().worldToScreen(p); return [r.left + a[0], r.top + a[1]]; }, point);
const click = async (page, point) => page.mouse.click(...await screen(page, point));
// A value typed into a Properties field.
const field = (page, label, value) => page.locator('#inspector input[aria-label="' + label + '"], #inspector input[aria-label^="' + label + ' ("]').first()
  .evaluate((i, v) => { i.value = v; i.dispatchEvent(new Event("change", {bubbles: true})); }, value);

// Opens a section of the Properties panel when it is closed.
const disclose = (page, title) => page.evaluate(title => {
  WaffleNavHost.flushChrome?.();
  const summary = [...document.querySelectorAll("#inspector summary")].find(s => s.textContent.trim() === title);
  if (!summary) throw Error("No " + title + " section in Properties.");
  if (!summary.parentElement.open) summary.click();
}, title);

// An edit that writes nothing in the project (its data travels beside it with each undo step): it is
// recorded from its declaration, compares nothing more and adds one undo step.
async function quiet(page, label, run) {
  await idle(page);
  const before = await state(page);
  await run(page);
  const after = await state(page);
  assert.equal(after.json, before.json, label + ": leaves the project as it is");
  assert.equal(after.missed, before.missed, label + ": declared everything it changed");
  assert.ok(after.scoped > before.scoped, label + ": was recorded from its declaration");
  assert.equal(after.full, before.full, label + ": did not compare the whole project");
  assert.equal(after.steps - before.steps, 1, label + ": one undo step");
}

async function documentSettings(page) {
  await show(page, "board");
  const settings = async run => { await disclose(page, "Document settings"); await run(); };
  await step(page, "document name", () => settings(() => field(page, "Name", "Main board")));
  await step(page, "document grid", () => settings(() => field(page, "Grid", "0.5mm")));
  await show(page, "sheet");
  await step(page, "visible grid", () => settings(() => field(page, "Visible grid", "2.54mm")));
  // A blank visible grid deletes doc.visibleGrid, so the sheet matches its snap grid again.
  await step(page, "visible grid matches the snap grid", () => settings(() => field(page, "Visible grid", "")));
  assert.equal(await page.evaluate(() => "visibleGrid" in WaffleNavHost.doc()), false);
  assert.equal(await page.locator('#inspector input[aria-label^="Visible grid ("]').getAttribute("placeholder"), "Match snap grid");
  // An imported sheet draws its own grid (Altium VISIBLEGRIDSIZE, KiCad 2.54 mm): the blank field says which.
  const sheetDrawing = drawing => page.evaluate(drawing => { const h = WaffleNavHost, d = h.doc(); h.edit(() => { if (drawing) d.schDrawing = drawing; else delete d.schDrawing; }, undefined, [{doc: d, items: [], fields: ["schDrawing"]}]); h.flushChrome?.(); }, drawing);
  await sheetDrawing({width: 297, height: 210, grid: 5.08, border: false, frame: []});
  await disclose(page, "Document settings");
  await page.waitForFunction(() => document.querySelector('#inspector input[aria-label^="Visible grid ("]')?.placeholder === "5.08");
  await sheetDrawing(null);
  await disclose(page, "Document settings");
  await page.waitForFunction(() => document.querySelector('#inspector input[aria-label^="Visible grid ("]')?.placeholder === "Match snap grid");
  await step(page, "hop-overs switch", () => settings(() => page.locator("#inspector").getByRole("switch", {name: /hop-over/i}).click()));
  await step(page, "hop-overs preference", () => page.evaluate(() => { WaffleNavHost.setPref("schematic.hopOvers", !WaffleNavHost.doc().hopOvers); }));
  await step(page, "rename document", async () => {
    await act(page, "rename-document");
    const dialog = page.locator("dialog[open]").filter({has: page.getByLabel("Rename document")});
    await dialog.getByLabel("Rename document").fill("Power sheet");
    await dialog.getByRole("button", {name: "Rename"}).click();
  });
}

async function clipboardAndWires(page) {
  await show(page, "sheet");
  await select(page, ["R2"]);
  // The copies float on the pointer once the paste tool is armed; a click places them.
  const place = async at => { await page.waitForFunction(() => WaffleNavHost.tool() === "paste"); await click(page, at); await page.evaluate(() => WaffleNavHost.setTool("select")); };
  await step(page, "paste a copy", async () => { await act(page, "copy"); await act(page, "paste"); await place([24, 30]); });
  await select(page, ["frame"]);
  await step(page, "duplicate", async () => { await act(page, "duplicate"); await place([30, 34]); });
  const mid = await page.evaluate(() => { const w = WaffleNavHost.doc().items.find(i => i.id === "wire"); return [(w.points[0][0] + w.points[1][0]) / 2, w.points[0][1]]; });
  await step(page, "split a wire", async () => { await page.evaluate(() => WaffleNavHost.setTool("split-wire")); await click(page, mid); });
  await step(page, "place a junction", async () => { await page.evaluate(() => WaffleNavHost.setTool("junction")); await click(page, [mid[0] + 2, mid[1]]); });
  await page.evaluate(() => WaffleNavHost.setTool("select"));
}

async function contextMenu(page) {
  await show(page, "board");
  await page.evaluate(() => WaffleLazy.need(["WaffleSignals", "WaffleCrossProbe", "WaffleContextMenu"]));
  const choose = async action => {
    await page.evaluate(() => { WaffleContextMenu.open(WaffleNavHost, 360, 180); });
    await page.locator(".nav-menu-portal").getByRole("menuitem", {name: "Net", exact: true}).hover();
    await page.locator('[data-menu-action="' + action + '"]').click();
  };
  await select(page, ["trackB2"]);
  await step(page, "declare a signal from a net", async () => {
    await choose("signals-panel");
    await page.waitForFunction(() => WaffleNavHost.project().signals?.signals?.length);
  });
  for (const [id, label, run] of [["trackA1", "delete the copper of a net", () => choose("delete-net-copper")],
    ["trackB1", "un-route a connection", () => act(page, "unroute-connection")]]) {
    await select(page, [id]);
    await step(page, label, async () => {
      await run();
      await page.waitForFunction(id => !WaffleNavHost.doc().items.some(i => i.id === id), id);
    });
  }
}

async function netColours(page) {
  await show(page, "board");
  await act(page, "nets-panel");
  const panel = page.locator(".panel-nets");
  await panel.getByRole("button", {name: "Clear colours"}).waitFor();
  const colour = (net, value) => page.evaluate(([net, value]) => {
    const row = [...document.querySelectorAll(".panel-nets tr[data-r]")].find(tr => tr.querySelector(".nets-col-name").textContent === net), p = document.querySelector(".nets-picker");
    p.addEventListener("click", e => e.preventDefault(), {once:true}); // the system's colour dialog stays shut
    row.querySelector(".nets-swatch").click(); p.value = value; p.dispatchEvent(new Event("change"));
  }, [net, value]);
  await step(page, "colour a net", () => colour("A2", "#ff8800"));
  await step(page, "another net colour", () => colour("B2", "#0088ff"));
  await step(page, "clear net colours", () => panel.getByRole("button", {name: "Clear colours"}).click());
  await page.evaluate(async () => {
    await WaffleLazy.need("WaffleRules");
    const h = WaffleNavHost, rules = WaffleRules.create();
    rules.netClasses = {Power: ["A2", "B2"]};
    h.edit(() => WaffleRules.store(h.doc(), h.project(), rules), "Add a net class");
  });
  await page.waitForFunction(() => WaffleNetsTable.rows().some(r => r.cls));
  await step(page, "colour nets by class", () => panel.getByRole("button", {name: "Colour by class"}).click());
}

// Palette entries run as the palette runs them: with the document, the pointer and the selection it captured.
const paletteContext = "({host: WaffleNavHost, kind: WaffleNavHost.doc().kind, docId: WaffleNavHost.currentId(), point: [20, 25], selection: []})";
async function palette(page) {
  await show(page, "board");
  await step(page, "palette: place a text", () => page.evaluate(async code => {
    await WaffleLazy.need(["WafflePalette", "WafflePalettePersonal"]);
    const context = eval(code), entry = WafflePalettePersonal.fallback({context, query: "REV A"}).find(e => e.key === "personal:create:text");
    await entry.run({context, query: "REV A"});
  }, paletteContext));
  await step(page, "palette: place a layout block", () => page.evaluate(async code => {
    await WaffleLazy.need(["WaffleBlocks"]);
    const h = WaffleNavHost, context = eval(code);
    const block = {...WaffleBlocks.capture(h.doc(), h.defs(), [20, 14], [34, 26], "Corner"), id: "block-1"};
    await WafflePalettePersonal.entries({...context, host: {...h, project: () => ({...h.project(), layoutBlocks: [block]})}})
      .find(e => e.key === "personal:block:block-1").run({context});
  }, paletteContext));
  await select(page, ["br2"]);
  await act(page, "copy");
  await step(page, "palette: paste a clipboard entry", () => page.evaluate(async code => {
    await WaffleLazy.need(["WaffleClipHistory"]);
    const context = eval(code), entry = WafflePalettePersonal.entries(context).find(e => e.key.startsWith("personal:clipboard:"));
    if (!entry) throw Error("The copy made no clipboard entry.");
    await entry.run({context});
  }, paletteContext));
  await show(page, "sheet");
  await step(page, "palette: place a net label", () => page.evaluate(async code => {
    const context = eval(code), entry = WafflePalettePersonal.fallback({context, query: "VBUS"}).find(e => e.key === "personal:create:net");
    await entry.run({context, query: "VBUS"});
  }, paletteContext));
}

// The palette's own insert entries, each run with the values its form would give.
const insert = (page, key, values = {}) => page.evaluate(async ([code, key, values]) => {
  await WaffleLazy.need(["WafflePalette", "WafflePaletteActions"]);
  const h = WaffleNavHost, base = eval(code), context = {...base, ...WafflePaletteActions.context(h, base)};
  const entry = WafflePaletteActions.entries(context).find(e => e.key === "insert:" + key);
  if (!entry) throw Error("The palette offers no " + key + " here: " + WafflePaletteActions.entries(context).map(e => e.key).join(" "));
  await entry.run({context, values});
}, [paletteContext, key, values]);
async function paletteInserts(page) {
  await show(page, "board");
  await step(page, "palette: via", () => insert(page, "pcb-via"));
  await step(page, "palette: board text", () => insert(page, "pcb-text", {text: "TP1"}));
  await step(page, "palette: a component new to the project", () => page.evaluate(async code => {
    const h = WaffleNavHost, base = eval(code), context = {...base, ...WafflePaletteActions.context(h, base)};
    const def = {...structuredClone(h.project().library.find(d => d.id === "std-c")), id: "bench-c", name: "Bench capacitor"};
    await WafflePaletteActions.placeLibrary(def, {context}, "4.7 uF");
  }, paletteContext));
  await show(page, "sheet");
  for (const [key, values] of [["sch-netlabel", {text: "SDA"}], ["sch-port", {text: "IN"}], ["sch-sheetsymbol", {name: "Child"}], ["sch-text", {text: "Note"}], ["sch-frame", {text: "Block"}]])
    await step(page, "palette: " + key, () => insert(page, key, values));
  // A panel document: one more row and one more column of boards.
  await page.evaluate(async () => {
    await WaffleLazy.need(["WafflePanel"]);
    const h = WaffleNavHost, p = h.project(), panel = {...WafflePanel.create(p, {board: "board"}), id: "panel"};
    h.edit(() => p.documents.push(panel), "Add a panel", [{doc: panel, items: [], fields: true}]);
    h.selectDocument("panel");
  });
  await step(page, "palette: add a board row", () => insert(page, "panel-rows"));
  await step(page, "palette: add a board column", () => insert(page, "panel-cols"));
}

async function projectRecords(page) {
  await show(page, "board");
  await step(page, "starter library", async () => {
    await page.evaluate(() => WaffleLazy.need("WafflePrefs").then(p => p.open("library")));
    await page.getByRole("button", {name: "Add starter library", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.project().library.some(d => /^starter-/.test(d.id)));
    await page.keyboard.press("Escape");
  });
  await step(page, "save a script in the project", async () => {
    await act(page, "scripting-console");
    await page.getByRole("button", {name: "Save this script"}).click();
    const dialog = page.getByRole("dialog", {name: "Save script", exact: true});
    await dialog.getByLabel("Script name").fill("Tidy");
    await dialog.getByLabel("Save location").selectOption("project");
    await dialog.getByRole("button", {name: "Save", exact: true}).click();
  });
  await step(page, "cross-sheet connection scope", async () => {
    await page.evaluate(async () => { await WaffleLazy.need(["WaffleProjectConnections", "WaffleRules"]); WaffleProjectConnections.open(WaffleNavHost); });
    const dialog = page.locator("dialog#project-connections-dialog[open]");
    await dialog.locator("input[name=project-net-scope][value=flat]").check();
    await dialog.getByRole("button", {name: "Apply"}).click();
  });
}

async function boardAndDocuments(page) {
  await show(page, "board");
  await step(page, "board perimeter", async () => {
    await disclose(page, "Document settings");
    await page.evaluate(() => [...document.querySelectorAll("#inspector button")].find(b => b.textContent.trim() === "Edit perimeter").click());
    const dialog = page.locator('dialog[open][aria-label="Board perimeter"]');
    await dialog.locator("textarea").fill("0, 0\n44, 0\n44, 30\n0, 30");
    await dialog.getByRole("button", {name: "Apply"}).click();
  });
  await step(page, "add a schematic sheet", async () => {
    await act(page, "add-schematic");
    const dialog = page.locator("dialog[open]").filter({has: page.getByLabel("Add schematic sheet")});
    await dialog.getByLabel("Add schematic sheet").fill("Outputs");
    await dialog.getByRole("button", {name: "Add", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.doc().name === "Outputs");
  });
  await step(page, "save an extension with the project", async () => {
    const installed = page.evaluate(async () => {
      await WaffleLazy.need("WaffleExtensions");
      await WaffleExtensions.install({"waffle-extension.json": JSON.stringify({id: "driver.note", name: "Driver note", version: "1.0.0", apiVersion: 1, main: "main.js", permissions: []}),
        "main.js": "module.exports.activate = () => {};"});
      await WaffleExtensions.addToProject("driver.note");
    });
    await page.locator("dialog.ext-consent[open]").getByRole("button", {name: "Install"}).click();
    await installed;
  });
}

async function test(browser) {
  const page = await open(browser);
  try {
    await documentSettings(page);
    await clipboardAndWires(page);
    await contextMenu(page);
    await netColours(page);
    await palette(page);
    await paletteInserts(page);
    await projectRecords(page);
    await boardAndDocuments(page);
  } finally { await page.close(); }
}
module.exports = test;
if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})})
    .then(async browser => { try { await test(browser); console.log("ok - declared shell edits"); } finally { await browser.close(); } })
    .catch(e => { console.error(e); process.exit(1); });
}
