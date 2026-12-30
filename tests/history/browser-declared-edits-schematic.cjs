"use strict";
// Schematic edits that declare what they change, each run with strict journal verification, then undone
// and redone (tests/support/declared-edits.cjs): the Properties rows of schematic objects and part
// fields, sheet symbols and their entries, sheet settings, the Place and Align commands, dynamic
// connectors, multichannel naming and board update, drawings and unit declarations.
const assert = require("node:assert/strict");
const declared = require("../support/declared-edits.cjs"), {open} = declared;
// A failure inside a step names the step.
const step = (page, label, run, options) => declared.step(page, label, run, options).catch(e => { if (!String(e.message).startsWith(label)) e.message = label + ": " + e.message; throw e; });

// The project the steps run on: the helper's sheet and board, plus schematic objects of each kind,
// a child sheet behind a sheet symbol and a second, empty sheet symbol.
async function setup() {
  await WaffleLazy.need(["WaffleSchObjects", "WaffleSchObjectInspector", "WaffleSchObjectTools", "WaffleSchObjectForms", "WaffleSchFields", "WaffleSchPlace"]);
  const A = Waffle, h = WaffleNavHost, p = h.project(), s = p.documents.find(d => d.id === "sheet"), S = WaffleSchObjects;
  const child = A.sheet("schematic", "Child"); child.id = "child";
  child.items.push({...S.make("port", [0, 0], {text: "IN", io: "input"}), id: "cin"}, {...S.make("port", [0, 10], {text: "OUT", io: "output"}), id: "cout"});
  p.documents.push(child);
  s.items.push(
    {...S.make("power", [60, 0], {text: "GND"}), id: "pwr"},
    {...S.make("port", [60, 10], {text: "SIG"}), id: "port"},
    {...S.make("offsheet", [60, 20], {text: "OFF"}), id: "off"},
    {id: "nl", kind: "netlabel", x: 60, y: 30, text: "NETA"},
    {id: "txt", kind: "label", x: 60, y: 40, text: "Free text"},
    {...S.make("sheetsymbol", [80, 0], {name: "U_Child", sheet: "child", entries: [{id: "e1", name: "IN", side: "left", offset: 2.54, io: "input"}]}), id: "sym"},
    {...S.make("sheetsymbol", [80, 40], {name: "U_New", entries: [{id: "e2", name: "A", side: "left", offset: 2.54, io: "input"}]}), id: "sym2"},
    {...S.make("frame", [-40, -40], {w: 20, h: 12, text: "Group"}), id: "group"});
  // A wire that ends on the sheet symbol's entry follows the entry when the symbol changes.
  const at = S.hotspots(s.items.find(i => i.id === "sym"))[0];
  s.items.push({id: "ewire", kind: "wire", points: [[at[0] - 10, at[1]], at]});
  s.items.find(i => i.id === "R1").parameters = {MPN: "RC0402"};
  // Parts whose symbol has a component type of its own.
  p.library.push({...A.clone(p.library.find(d => d.id === "std-c")), id: "typed", componentKind: "standardNoBom"});
  for (const [n, id] of ["T1", "T2", "T3"].entries()) s.items.push({id, kind: "part", ref: id, def: "typed", value: "1u", x: n * 13, y: 60, angle: 0, pinNets: {}});
  h.selectDocument("sheet"); h.setTool("select"); h.view().fit(s, h.defs()); h.redraw();
  WaffleJournal.record(p);
}

// Properties: select the object, then change the row named by its accessible label.
const select = (page, ids) => page.evaluate(ids => { const h = WaffleNavHost; h.select(ids); h.flushChrome?.(); }, ids);
async function row(page, label, value, scope = "#inspector") {
  const find = ([label, , scope]) => { const all = [...document.querySelectorAll(scope + " [aria-label]")], named = e => e.getAttribute("aria-label"); return all.find(e => named(e) === label) || all.find(e => named(e).startsWith(label + " (")); };
  // Rows of a module that loads on first use arrive after the panel is built.
  await page.waitForFunction(find, [label, value, scope]).catch(() => {});
  await page.evaluate(([label, value, scope]) => {
    const all = [...document.querySelectorAll(scope + " [aria-label]")], named = e => e.getAttribute("aria-label");
    const e = all.find(e => named(e) === label) || all.find(e => named(e).startsWith(label + " (")) || (() => { throw Error("No control " + label + " in " + scope + ": " + all.map(named).join(", ")); })();
    if (e.type === "checkbox") e.click();
    else { e.value = value; e.dispatchEvent(new Event("change", {bubbles: true})); }
  }, [label, value, scope]);
}
const press = (page, name, scope = "#inspector") => page.locator(scope).getByRole("button", {name, exact: true}).first().click();
const act = (page, command) => page.evaluate(command => WaffleNavHost.act(command), command);

async function objects(page) {
  // Power port, port, off-sheet connector, net label, free text, frames.
  await select(page, ["pwr"]);
  await step(page, "power port net", () => row(page, "Net", "VCC"));
  await select(page, ["pwr"]);
  await step(page, "power port style", () => row(page, "Style", "arrow"));
  await select(page, ["pwr"]);
  await step(page, "power port rotation", () => row(page, "Rotation (°)", "2"));
  await select(page, ["pwr"]);
  await step(page, "power port name shown", () => row(page, "Show net name"));
  await select(page, ["port"]);
  await step(page, "port name", () => row(page, "Name", "SIG2"));
  await select(page, ["port"]);
  await step(page, "port I/O type", () => row(page, "I/O type", "output"));
  await select(page, ["port"]);
  await step(page, "port width", () => row(page, "Width", "12"));
  await select(page, ["port"]);
  await step(page, "port rotation", () => row(page, "Rotation (°)", "90"));
  await select(page, ["port"]);
  await step(page, "port signal directive", () => row(page, "Signal", "CLK"));
  await select(page, ["port"]);
  await step(page, "port polarity directive", () => row(page, "Polarity", "1"));
  await select(page, ["port"]);
  await step(page, "port tags directive", () => row(page, "Tags", "fast, clock"));
  await select(page, ["off"]);
  await step(page, "off-sheet connector I/O type", () => row(page, "I/O type", "input"));
  await select(page, ["txt"]);
  await step(page, "text link", () => row(page, "URL", "https://example.com/a"));
  await select(page, ["frame"]);
  await step(page, "text frame text", () => row(page, "Text", "Another note"));
  await select(page, ["frame"]);
  await step(page, "text frame width", () => row(page, "Width", "14"));
  await select(page, ["frame"]);
  await step(page, "text frame note style", () => row(page, "Note style"));
  await select(page, ["frame"]);
  await step(page, "text frame border", () => row(page, "Border"));
  await select(page, ["group"]);
  await step(page, "frame name", () => row(page, "Name", "Supply"));
  await select(page, ["group"]);
  await step(page, "frame height", () => row(page, "Height", "16"));
}

async function sheetSymbols(page) {
  await select(page, ["sym"]);
  await step(page, "sheet symbol designator", () => row(page, "Designator", "U_Stage"));
  await select(page, ["sym"]);
  await step(page, "sheet symbol width", () => row(page, "Width", "30"));
  await select(page, ["sym"]);
  await step(page, "sheet entry name", () => row(page, "Entry name", "INPUT"));
  await select(page, ["sym"]);
  await step(page, "sheet entry I/O type", () => row(page, "Entry I/O type", "bidirectional"));
  await select(page, ["sym"]);
  await step(page, "sheet entry side", () => row(page, "Entry side", "right"));
  await select(page, ["sym"]);
  await step(page, "fit to entries", () => press(page, "Fit to entries"));
  await select(page, ["sym"]);
  // Sync entries opens the difference dialog (sheet-sync.js); its Apply changes is the edit.
  await press(page, "Sync entries");
  await press(page, "Sync from entries", "dialog.sheet-sync-dialog[open]");
  await step(page, "synchronise entries", () => press(page, "Apply changes", "dialog.sheet-sync-dialog[open]"));
  await press(page, "Cancel", "dialog.sheet-sync-dialog[open]");
  await select(page, ["sym"]);
  await step(page, "remove a sheet entry", () => page.locator("#inspector .sch-entry-remove").first().click());
  await select(page, ["sym2"]);
  await step(page, "create a child sheet", () => press(page, "Create child sheet"));
  await select(page, ["sym2"]);
  await step(page, "choose the child sheet", () => row(page, "Child sheet", "child"));
}

async function parts(page) {
  // A part's own rows, its Parameters grid and a parameter's unit.
  await select(page, ["R1"]);
  await step(page, "hide a part's designator", () => row(page, "Show designator"));
  await select(page, ["R1"]);
  await step(page, "hide a part's comment", () => row(page, "Show comment"));
  await select(page, ["R1"]);
  await step(page, "show a parameter on the sheet", () => row(page, "Show MPN on the sheet"));
  await select(page, ["R1"]);
  await step(page, "parameter value", () => row(page, "MPN value", "RC0603"));
  await select(page, ["R1"]);
  await step(page, "add a parameter", async () => { await row(page, "New parameter name", "Tolerance"); await page.evaluate(() => { document.querySelector('#inspector [aria-label="New parameter value"]').value = "1%"; }); await press(page, "Add"); });
  await select(page, ["R1"]);
  await step(page, "declare a parameter's unit", async () => {
    await page.locator('#inspector [aria-label="Unit for MPN"]').click();
    const unit = page.locator(".query-field-declaration");
    await unit.locator("input").fill("V");
    await unit.getByRole("button", {name: "Save unit"}).click();
  });
  await select(page, ["R1"]);
  await step(page, "remove a parameter", () => page.locator("#inspector .sch-param-grid .sch-entry-remove:not([disabled])").first().click());
  // A part takes another component type than its symbol's, Standard too: one part, and several.
  for (const ids of [["T1"], ["T2", "T3"]]) {
    const shown = () => page.locator('#inspector [aria-label="Component type"]').inputValue();
    await select(page, ids);
    assert.equal(await shown(), "standardNoBom");
    await step(page, "component type of " + ids.join(" and "), () => row(page, "Component type", "standard"));
    await select(page, []); await select(page, ids);
    assert.equal(await shown(), "standard");
  }
  // A part's designator text, selected on the canvas: its text, visibility, position, rotation and size.
  const field = async (id, key = "ref") => {
    await select(page, []);
    const at = await page.evaluate(([id, key]) => { const h = WaffleNavHost, f = WaffleSchFields.find(h.doc(), h.defs(), {id, key}), q = WaffleSchFields.quad(f), r = h.canvas().getBoundingClientRect();
      const c = q.reduce((a, p) => [a[0] + p[0] / q.length, a[1] + p[1] / q.length], [0, 0]), s = h.view().worldToScreen(c); return [r.left + s[0], r.top + s[1]]; }, [id, key]);
    await page.mouse.click(...at);
    await page.locator('#inspector [aria-label="X (from part)"], #inspector [aria-label^="X (from part)"]').first().waitFor();
  };
  await field("R2");
  await step(page, "field text", () => row(page, "Text", "R22"));
  await field("R2");
  await step(page, "field rotation", () => row(page, "Rotation (°)", "90"));
  await field("R2");
  await step(page, "field font size", () => row(page, "Font size (pt)", "14"));
  await field("R2");
  await step(page, "field hidden", () => row(page, "Visible"));
  await field("R3", "value");
  await step(page, "field position", () => row(page, "X (from part)", "3mm"));
}

async function sheet(page) {
  // Sheet settings, with nothing selected.
  const settings = async () => { await select(page, []); await page.evaluate(() => { for (const d of document.querySelectorAll("#inspector details")) d.open = true; }); await page.locator('#inspector [aria-label="Sheet size"]').waitFor(); };
  await settings();
  await step(page, "sheet size", () => row(page, "Sheet size", "A3"));
  await settings();
  await step(page, "sheet orientation", () => row(page, "Orientation", "portrait"));
  await settings();
  await step(page, "sheet zones", () => row(page, "Zones across", "6"));
  await settings();
  await step(page, "title block value", () => row(page, "Title", "Declared edits"));
  await settings();
  await step(page, "second title block value", () => row(page, "Revision", "B"));
  await settings();
  await step(page, "title block", () => row(page, "Title block", "ansi"));
}

const screen = (page, point) => page.evaluate(p => { const h = WaffleNavHost, r = h.canvas().getBoundingClientRect(), a = h.view().worldToScreen(p); return [r.left + a[0], r.top + a[1]]; }, point);
const dialog = (page, title) => page.locator("dialog[open]").filter({hasText: title}).last();

async function commands(page) {
  // Place and Align commands of the sheet.
  await select(page, ["R1", "R2", "R3"]);
  await step(page, "spacing of three parts", async () => {
    // The command loads its module on first use.
    const was = await page.evaluate(() => WaffleNavHost.undoSteps().history.length);
    await act(page, "spacing-v-more");
    await page.waitForFunction(was => WaffleNavHost.undoSteps().history.length > was, was);
  });
  await select(page, ["R3"]);
  await step(page, "No ERC on unused pins", async () => { await act(page, "sch-noerc-unused"); await page.waitForFunction(() => WaffleNavHost.doc().items.some(i => i.kind === "noerc")); });
  await select(page, []);
  await step(page, "hop-overs", () => act(page, "sch-hop-overs"));
  // Restore source appearance needs the original SchDoc; this is the write it makes and its declaration.
  await step(page, "restored sheet appearance", () => page.evaluate(() => { const h = WaffleNavHost, doc = h.doc(); h.edit(() => { doc.schRestored = {items: {}}; }, undefined, [{doc, items: [], fields: ["schRestored"]}]); }));
  // A sheet entry added on a sheet symbol's border: the symbol grows and the wire on its entry follows.
  await step(page, "add a sheet entry", async () => {
    await act(page, "sch-sheet-entry");
    const at = await page.evaluate(() => { const i = WaffleNavHost.doc().items.find(i => i.id === "sym"); return [i.x + 5.08, i.y + i.h]; });
    await page.mouse.click(...await screen(page, at));
    const form = dialog(page, "Add sheet entry");
    await form.getByLabel("Name").fill("EXTRA");
    await form.getByRole("button", {name: "Add"}).click();
    await page.waitForFunction(() => WaffleNavHost.doc().items.find(i => i.id === "sym").entries.some(e => e.name === "EXTRA"));
    await act(page, "select");
  });
  // A sheet symbol for a new sheet: the click adds both.
  await step(page, "new sheet for a sheet symbol", async () => {
    await act(page, "sch-sheet-symbol");
    const form = dialog(page, "Place sheet symbol");
    await form.getByLabel("Child sheet").selectOption("*new");
    await form.getByLabel("New sheet name").fill("Amplifier");
    await form.getByRole("button", {name: "Place"}).click();
    await page.waitForFunction(() => WaffleNavHost.tool() === "sch-place");
    await page.evaluate(() => WaffleSchObjects.click([160, 40]));
    await page.waitForFunction(() => WaffleNavHost.project().documents.some(d => d.name === "Amplifier"));
  });
  await page.evaluate(() => WaffleNavHost.selectDocument("sheet"));
  // Align objects: Left lines the parts up on the first one's left edge; Cancel moves nothing.
  const lefts = () => page.evaluate(() => { const h = WaffleNavHost, d = h.doc(); return ["R1", "R2", "R3"].map(id => Math.round(WaffleGuides.itemBox(d.items.find(i => i.id === id), h.defs(), d.kind)[0] * 1000) / 1000); });
  await select(page, ["R1", "R2", "R3"]);
  const before = await lefts();
  assert.notEqual(new Set(before).size, 1, "the parts start unaligned");
  await act(page, "align-dialog");
  const align = page.getByRole("dialog", {name: "Align objects", exact: true});
  await align.getByRole("radio", {name: "Left", exact: true}).check();
  await align.getByRole("button", {name: "Cancel", exact: true}).click();
  assert.deepEqual(await lefts(), before, "Cancel aligns nothing");
  await step(page, "align left", async () => {
    await act(page, "align-dialog");
    await align.getByRole("radio", {name: "Left", exact: true}).check();
    await align.getByRole("button", {name: "Align", exact: true}).click();
    await page.waitForFunction(() => { const h = WaffleNavHost, d = h.doc(); return new Set(["R1", "R2", "R3"].map(id => Math.round(WaffleGuides.itemBox(d.items.find(i => i.id === id), h.defs(), d.kind)[0] * 1000))).size === 1; });
  });
  // Find similar objects: Select selects the matching parts and keeps the view; Select and zoom also moves the view.
  const view = () => page.evaluate(() => WaffleNavHost.view().worldToScreen([0, 0]).map(v => Math.round(v)));
  const parts = await page.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "part" && /^R/.test(i.ref)).map(i => i.id).sort());
  const similar = page.getByRole("dialog", {name: "Find similar objects", exact: true});
  const findSimilar = async button => {
    await select(page, ["R1"]);
    await act(page, "find-similar");
    await similar.getByRole("button", {name: button, exact: true}).click();
    await similar.waitFor({state: "detached"});
    await page.waitForFunction(n => WaffleNavHost.selection().length === n, parts.length);
  };
  const was = await view();
  await findSimilar("Select");
  assert.deepEqual((await page.evaluate(() => [...WaffleNavHost.selection()].sort())), parts, "Select selects every similar part");
  assert.deepEqual(await view(), was, "Select keeps the view");
  await findSimilar("Select and zoom");
  await page.waitForFunction(was => JSON.stringify(WaffleNavHost.view().worldToScreen([0, 0]).map(v => Math.round(v))) !== JSON.stringify(was), was);
  // Paste array was a form on main: one Enter after typing the spacing applies it and runs Place array.
  await select(page, ["R1"]);
  await act(page, "copy");
  await act(page, "paste-array");
  const array = page.getByRole("dialog", {name: "Paste array", exact: true});
  const spacing = array.locator(".ui-prop-row").filter({hasText: "X spacing"}).locator("input");
  await spacing.fill("5mm");
  await spacing.press("Enter");
  await array.waitFor({state: "detached", timeout: 3000});
  // The placement loads after the form closes. Escape must cancel it before testing template Undo.
  await page.waitForFunction(() => WaffleNavHost.tool() === "paste");
  await page.keyboard.press("Escape");
  await page.waitForFunction(() => !WaffleNavHost.liveTool());
  // Sheet templates: Apply template sets the sheet the template names; Cancel sets nothing.
  await select(page, []);
  const sheet = () => page.evaluate(() => { const s = WaffleNavHost.doc().sheet || {}; return [s.size, s.titleBlock]; });
  const templates = page.getByRole("dialog", {name: "Sheet templates and title blocks", exact: true});
  const pick = async () => { await act(page, "sch-sheet-template"); await templates.getByRole("combobox", {name: "Sheet template", exact: true}).selectOption("builtin-a3-iso"); };
  const unchanged = await sheet();
  await pick();
  await templates.getByRole("button", {name: "Cancel", exact: true}).click();
  assert.deepEqual(await sheet(), unchanged, "Cancel applies nothing");
  await step(page, "apply a sheet template", async () => {
    await pick();
    await templates.getByRole("button", {name: "Apply template", exact: true}).click();
    await page.waitForFunction(() => { const s = WaffleNavHost.doc().sheet || {}; return s.size === "A3" && s.titleBlock === "iso"; });
  });
}

// Channels: a sheet symbol that repeats a sheet twice; the board takes a footprint per channel part and a room per channel.
async function channelSetup() {
  await WaffleLazy.need(["WaffleSchObjects", "WaffleMultichannelUI", "WaffleRooms"]);
  const A = Waffle, h = WaffleNavHost, p = h.project(), s = p.documents.find(d => d.id === "sheet"), S = WaffleSchObjects;
  const channel = A.sheet("schematic", "Channel"); channel.id = "channel";
  for (const [id, x] of [["C1", 0], ["C2", 20]]) channel.items.push({id, kind: "part", ref: id.replace("C", "R1"), def: "std-r", value: "1k", x, y: 0, angle: 0, pinNets: {}, link: "l" + id});
  p.documents.push(channel);
  s.items.push({...S.make("sheetsymbol", [80, 0], {name: "Repeat(CH,1,2)", sheet: "channel"}), id: "rep"});
  h.selectDocument("sheet"); WaffleJournal.record(p);
}
async function multichannel(browser) {
  const page = await open(browser, {setup: channelSetup});
  try {
    await step(page, "update the board from channels", async () => { await act(page, "mc-sync"); await page.waitForFunction(() => WaffleNavHost.doc().rooms?.length === 2); });
    const manager = page.getByRole("dialog", {name: "Multichannel", exact: true}), replicate = page.getByRole("dialog", {name: "Copy room formats", exact: true});
    await act(page, "multichannel");
    await step(page, "channel naming", async () => { await manager.getByLabel("Channel naming").selectOption("index"); await manager.getByRole("button", {name: "Apply naming"}).click(); });
    // A changed naming is stored in one step and the board follows in the next.
    await step(page, "naming, then the board", async () => { await manager.getByLabel("Channel naming").selectOption("suffix"); await manager.getByRole("button", {name: "Update board from channels"}).click(); }, {steps: 2});
    await manager.getByRole("button", {name: "Close"}).click();
    // Copy Room Formats: the reference room's placement and copper go to the other room.
    await page.evaluate(() => {
      const h = WaffleNavHost, b = h.doc(), room = b.rooms[0], parts = WaffleRooms.members(b, room);
      for (const [k, part] of parts.entries()) Object.assign(part, {x: part.x + 1 + k, y: part.y + 2, angle: 90});
      const track = {id: "roomtrack", kind: "track", layer: "Top", width: .25, net: "", points: [[parts[0].x, parts[0].y], [parts[1].x, parts[1].y]]};
      h.edit(() => b.items.push(track), "Reference room", [track, ...parts]);
    });
    await act(page, "room-replicate");
    await step(page, "copy room formats", () => replicate.getByRole("button", {name: "Apply"}).click());
    await replicate.getByRole("button", {name: "Close"}).click();
  } finally { await page.close(); }
}

// A drawing: the new document, then edits of the drawing (a sheet added, the sheet's size).
async function drawings(page) {
  await page.evaluate(() => WaffleLazy.need(["WaffleDrawingUI"]));
  await step(page, "add a drawing", async () => {
    await act(page, "add-drawing");
    await page.getByRole("dialog", {name: "Add drawing", exact: true}).getByRole("button", {name: "Add", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.doc().kind === "drawing");
  });
  await page.evaluate(() => WaffleNavHost.selectDocument(WaffleNavHost.project().documents.find(d => d.kind === "drawing").id));
  await step(page, "add a drawing sheet", () => act(page, "drawing-sheet"));
  await step(page, "drawing sheet size", () => row(page, "Sheet 1 size", "A4"));
  await step(page, "drawing sheet name", () => row(page, "Sheet 1 name", "Outline and drills"));
  await step(page, "drawing note", () => press(page, "Add note"));
}

// Copies retain their project, sheet and item IDs. An unanswered form belongs to just one copy.
async function pendingForms(page) {
  const results = await page.evaluate(async () => {
    await WaffleLazy.need(["WaffleSchObjects","WaffleSchObjectForms","WaffleSchHarness"]);
    const h = WaffleNavHost, forms = WaffleSchObjectForms, ctx = {...h, ...WaffleSchObjects.toolHost};
    const project = Waffle.project("Original", []), sheet = project.documents[0];
    const child = Waffle.sheet("schematic", "Child");
    child.items.push(WaffleSchObjects.make("port", [0,0], {text:"IN", io:"input"}));
    project.documents.push(child);
    sheet.items.push(WaffleSchObjects.make("sheetsymbol", [0,0], {name:"U_CHILD", sheet:child.id}),
      WaffleSchHarness.make("harnessconnector", [50,0], {harnessType:"SPI"}));
    await h.replaceProject(project, {force:true, dirty:false});
    const original = h.activeProjectId();
    await h.openProject(Waffle.clone(project), {dirty:false, forceNewSlot:true});
    const copy = h.activeProjectId(), results = [];
    const unchanged = p => p.documents.length === 3 && p.documents[0].items.every(i => !i.entries.length);
    let placed = false;
    for (const prompt of [() => forms.sheetEntry(ctx,[0,5]), () => forms.harnessEntry(ctx,[50,5]),
      () => forms.sheetSymbol(ctx, () => {placed = true;})]) {
      await h.activateProject(original);
      await h.selectDocument(sheet.id);
      const source = h.doc(), answer = prompt(), form = document.querySelector(".sch-ask");
      await h.activateProject(copy);
      await h.selectDocument(sheet.id);
      if (h.doc() === source || h.doc().id !== source.id || h.project().id !== project.id) throw Error("Expected the other copy");
      form.querySelector(".is-primary").click();
      await answer;
      results.push(unchanged(project) && unchanged(h.project()) && !h.isDirty() && !placed);
    }
    await h.activateProject(original);
    await h.selectDocument(sheet.id);
    await WaffleSchObjects.command("sch-image", {...ctx, setTool:() => {placed = true;},
      pickFile:async () => ({name:"test.png", async arrayBuffer() {
        await h.activateProject(copy);
        await h.selectDocument(sheet.id);
        return new ArrayBuffer(1);
      }})});
    results.push(h.activeProjectId() === copy && !placed);
    await h.activateProject(original);
    await h.selectDocument(sheet.id);
    await WaffleSchObjects.command("sch-sync-entries", ctx);
    const dialog = document.querySelector("dialog.sheet-sync-dialog[open]");
    const button = name => [...dialog.querySelectorAll("button")].find(b => b.textContent.trim() === name);
    button("Sync from ports").click();
    const apply = button("Apply changes");
    if (apply.disabled) throw Error("Expected pending sheet entry");
    await h.activateProject(copy);
    await h.selectDocument(sheet.id);
    apply.click();
    results.push(unchanged(project) && unchanged(h.project()) && !h.isDirty());
    return results;
  });
  assert.deepEqual(results, [true, true, true, true, true], "switching projects cancels pending entries, placement and synchronization");
}

async function pendingNotebookEditors(page) {
  const opened = await page.evaluate(async () => {
    const calls = [], lazy = WaffleLazy, h = WaffleNavHost;
    const items = [
      {kind:"textframe", richText:{}, id:"text"},
      {kind:"image", asset:{}, id:"image"},
      {kind:"textframe", widget:{type:"table"}, id:"widget"}
    ].map(item => ({...item, x:0, y:0, w:10, h:10}));
    const source = {documents:[{id:"sheet", items}]}, other = structuredClone(source);
    let project = source;
    const ctx = {...h, project:() => project, doc:() => project.documents[0], unit:() => "mm"};
    for (const item of items) {
      const section = document.createElement("section");
      WaffleSchObjects.inspector(section, item, ctx);
      const edit = [...section.querySelectorAll("button")].find(b => b.textContent.startsWith("Edit "));
      for (const switchProject of [true, false]) {
        project = source;
        const record = value => calls.push([value.id ?? value, project === source]);
        let resume;
        globalThis.WaffleLazy = {...lazy, need:() => new Promise(resolve => { resume = resolve; })};
        try { edit.click(); } finally { globalThis.WaffleLazy = lazy; }
        if (switchProject) project = other;
        resume({edit:record, open:record});
        await new Promise(requestAnimationFrame);
      }
    }
    return calls;
  });
  assert.deepEqual(opened, [["text", true], ["image", true], ["widget", true]], "only the requesting notebook opens its editor");
}

async function test(browser) {
  await multichannel(browser);
  const page = await open(browser, {setup});
  try {
    await objects(page);
    await sheetSymbols(page);
    await parts(page);
    await sheet(page);
    await commands(page);
    await drawings(page);
    await pendingForms(page);
    await pendingNotebookEditors(page);
  } finally { await page.close(); }
}
module.exports = test;
if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})})
    .then(async browser => { try { await test(browser); console.log("ok - declared schematic edits"); } finally { await browser.close(); } })
    .catch(e => { console.error(e); process.exit(1); });
}
