"use strict";
// Library edits that declare what they change, each run with strict journal verification, then undone
// and redone (tests/support/declared-edits.cjs): the Library panel and the Library tab (lifecycle,
// copies, footprints, placed parts), the symbol and footprint editors' Save, symbol styles, related
// parts, component swaps, generic parts, placeholders and dynamic connectors.
const assert = require("node:assert/strict");
const declared = require("../support/declared-edits.cjs"), {open} = declared;
// A failure inside a step names the step.
const step = (page, label, run, options) => declared.step(page, label, run, options).catch(e => { if (!String(e.message).startsWith(label)) e.message = label + ": " + e.message; throw e; });

const act = (page, command) => page.evaluate(command => WaffleNavHost.act(command), command);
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

// The project the steps run on: the helper's sheet and board, a component with two footprints placed on
// the sheet and a two-gate component placed on the sheet.
async function setup() {
  await WaffleLazy.need(["WaffleLibrary", "WaffleSchObjects", "WaffleSchObjectInspector"]);
  const A = Waffle, h = WaffleNavHost, p = h.project(), s = p.documents.find(d => d.id === "sheet"), clone = x => JSON.parse(JSON.stringify(x));
  const r = p.library.find(d => d.id === "std-r"), c = p.library.find(d => d.id === "std-c");
  // Two footprints: the resistor's own and the capacitor's under another name.
  const two = clone(r); two.id = "two-fp"; two.name = "Two footprints";
  two.footprints = [clone(r.footprint), {...clone(c.footprint), name: "Alternate"}]; two.activeFootprint = r.footprint.name;
  two.parameters = {Rating: "5"};
  // Two gates: the resistor's symbol twice, pins 1-2 in gate 1 and 3-4 in gate 2.
  const gates = clone(r); gates.id = "two-gates"; gates.name = "Two gates";
  const pins = r.symbol.pins, shapes = r.symbol.shapes || [];
  gates.symbol = {...clone(r.symbol), parts: 2, pins: [...pins.map(q => ({...clone(q), part: 1})), ...pins.map((q, k) => ({...clone(q), number: String(k + 3), part: 2}))],
    shapes: [...shapes.map(x => ({...clone(x), part: 1})), ...shapes.map(x => ({...clone(x), part: 2}))]};
  gates.symbol.displayModes = ["Normal", "Alternate"];
  gates.footprint = {...clone(r.footprint), pads: [...r.footprint.pads.map(clone), ...r.footprint.pads.map((q, k) => ({...clone(q), number: String(k + 3), x: q.x, y: q.y + 3}))]};
  p.library.push(two, gates);
  s.items.push({id: "T1", kind: "part", ref: "T1", def: "two-fp", value: "1k", x: 0, y: 30, angle: 0, pinNets: {}},
    {id: "G1", kind: "part", ref: "G1", def: "two-gates", value: "", x: 20, y: 30, angle: 0, pinNets: {}, unit: 1});
  // A library source with one component the project does not have yet.
  const shared = clone(c); shared.id = "src-a"; shared.name = "Source cap"; shared.rev = 1;
  if (!WaffleLibrary.sourceStore.save([{id: "lib1", name: "Shared", description: "", defs: [shared], path: "", added: new Date().toISOString()}])) throw Error("The library source could not be stored.");
  h.selectDocument("sheet"); h.setTool("select"); h.view().fit(s, h.defs()); h.redraw();
  WaffleUndoStore.record(p);
}

// The component list and detail of the Library dock or of the Library tab: choose a component by name,
// then one of its actions from the More menu.
const DOCK = {name: "Library dock", rows: ".panel-library .lib-row:not([inert])", panel: ".panel-library", search: ".panel-library input[aria-label='Search the library']"};
const TAB = {name: "Library tab", rows: ".lib-ws-table-wrap tbody tr", panel: ".lib-ws-insp"};
const choose = async (page, at, name) => {
  // The dock groups a family's members under one row; a search lists them singly.
  if (at.search) await page.locator(at.search).fill(name);
  await page.locator(at.rows).filter({hasText: name}).first().click();
  await page.locator(at.panel + " button[aria-label='More component actions']").waitFor();
};
const more = async (page, at, item) => {
  const button = page.locator(at.panel + " button[aria-label='More component actions']"), entry = page.getByRole("menuitem").filter({hasText: item}).last();
  await button.click();
  // A menu left open by the last action closes on this click: open it again.
  if (!await entry.isVisible().catch(() => false)) { await page.waitForTimeout(150); if (!await entry.isVisible().catch(() => false)) await button.click(); }
  await entry.evaluate(e => e.click());
};

async function components(page, at) {
  await choose(page, at, "Resistor");
  await step(page, at.name + ": lifecycle state", () => page.locator(at.panel + " select[aria-label='Lifecycle state']").selectOption("deprecated"));
  await choose(page, at, "Resistor");
  await step(page, at.name + ": duplicate a component", () => more(page, at, /^Duplicate/));
  await choose(page, at, "Resistor copy");
  await step(page, at.name + ": delete a component", () => more(page, at, /^Delete/));
  await page.evaluate(() => { WaffleNavHost.project().documents.find(d => d.id === "board").items.find(i => i.id === "br2").pinNets["9"] = "STALE"; WaffleUndoStore.record(WaffleNavHost.project()); });
  await choose(page, at, "Resistor");
  await step(page, at.name + ": update placed parts", () => more(page, at, /^Update placed parts/));
}
// The default footprint of a component with two, then the other footprint removed.
async function footprints(page, at) {
  await choose(page, at, "Two footprints");
  await step(page, at.name + ": default footprint", () => page.locator(at.panel + ' [data-footprint-name="Alternate"]').click());
  await choose(page, at, "Two footprints");
  await step(page, at.name + ": remove a footprint", () => page.locator(at.panel + ' button[aria-label^="Remove footprint R"]').evaluate(b => b.click()));   // the row's action shows on hover
}

// The gate and display mode of the selected part, from the Library dock's bar.
async function gates(page) {
  await select(page, ["G1"]);
  const bar = page.locator(".panel-library .lib-gate");
  await step(page, "gate shown by a part", () => bar.getByRole("button", {name: "B", exact: true}).click());
  await select(page, ["G1"]);
  await step(page, "display mode of a part", () => bar.getByRole("button", {name: "Normal", exact: true}).click());   // the part shows the alternate mode since partRows
}

// A placed part's library rows in Properties: the component's lifecycle, the part's display mode and footprint.
async function partRows(page) {
  await select(page, ["R1"]);
  await step(page, "lifecycle from a part", () => row(page, "Lifecycle state", "review"));
  await select(page, ["G1"]);
  await step(page, "display mode from a part", () => row(page, "Display mode", "1"));
  await select(page, ["T1"]);
  await step(page, "footprint of a part", () => row(page, "Footprint", "Alternate"));
  // A library parameter's unit is declared on the component.
  await select(page, ["T1"]);
  await step(page, "unit of a library parameter", async () => {
    await page.locator('#inspector [aria-label="Unit for Rating"]').click();
    const unit = page.locator(".query-field-declaration");
    await unit.locator("input").fill("V");
    await unit.getByRole("button", {name: "Save unit"}).click();
  });
}

// Dialogs that write library definitions: symbol styles, related components, a component replaced by another.
async function dialogs(page) {
  await step(page, "symbol styles", async () => {
    await act(page, "symbols");
    const styles = page.getByRole("dialog", {name: "Symbol styles", exact: true});
    await styles.getByLabel("Resistors").selectOption({index: 1});
    await styles.getByRole("button", {name: "Apply to project"}).click();
    await styles.getByRole("button", {name: "Close", exact: true}).click().catch(() => {});
  });
  await select(page, ["R1"]);
  await act(page, "related-components");
  const related = page.getByRole("dialog", {name: "Related components", exact: true});
  await step(page, "add a related component", async () => { await related.getByLabel("Manufacturer part number").fill("RC0603FR-0710KL"); await related.getByRole("button", {name: "Add", exact: true}).click(); });
  await step(page, "remove a related component", () => related.getByRole("button", {name: "Remove"}).first().click());
  await related.evaluate(d => d.close());
  await select(page, ["R2"]);
  await step(page, "replace a component", async () => {
    await act(page, "swap-library");
    // A press selects the part; Replace replaces it.
    const pick = page.getByRole("dialog", {name: "Replace R2", exact: true});
    await pick.getByRole("option").filter({hasText: "Capacitor"}).first().click();
    await pick.getByRole("button", {name: "Replace", exact: true}).click();
  });
}

// Generic parts, placeholders and a dynamic connector, placed for the steps below.
async function genericSetup() {
  await WaffleLazy.need(["WaffleLibrary", "WaffleGenericPartsUI", "WaffleDynamicSymbol", "WaffleSchObjects", "WaffleSchObjectInspector"]);
  const A = Waffle, h = WaffleNavHost, p = h.project(), s = p.documents.find(d => d.id === "sheet"), GP = WaffleGenericParts, clone = x => JSON.parse(JSON.stringify(x));
  const place = (id, at, spec) => { const made = GP.place(p, s, at, spec); made.part.id = id; return made; };
  place("GR", [0, 50], {family: "resistor", value: "10k", package: "0603"});
  place("GC", [30, 50], {family: "connector", rows: 1, cols: 4});
  place("GO", [60, 50], {family: Object.keys(WafflePlaceholders.FAMILIES)[0]});
  // A generic capacitor whose definition was edited by hand offers Regenerate.
  const cap = place("GK", [0, 70], {family: "capacitor", value: "100n", package: "0603"});
  cap.def.symbol.pins[0].name = "edited";
  // A library resistor with a manufacturer part number: a candidate to bind the generic resistor to,
  // with the value and package the steps give that resistor.
  const maker = clone(p.library.find(d => d.id === "std-r")); maker.id = "maker-r"; maker.name = "RC0402 22k";
  maker.parameters = {MPN: "RC0402FR-0722KL", Manufacturer: "Yageo", Value: "22k", Package: "0402"};
  p.library.push(maker);
  // A wire on the generic resistor's first pin follows the pin when the package changes.
  const pin = A.pins(s.items.find(i => i.id === "GR"), p.library.find(d => d.id === s.items.find(i => i.id === "GR").def), "schematic")[0].at;
  s.items.push({id: "gwire", kind: "wire", points: [[pin[0] - 10, pin[1]], pin]});
  await h.replaceProject(p, {force: true, dirty: false});
  h.selectDocument("sheet"); h.setTool("select"); h.view().fit(s, h.defs()); h.redraw();
  WaffleUndoStore.record(p); WaffleUndoStore.prime();
}
const box = "#inspector .gp-inspector";
async function generics(page) {
  await select(page, ["GR"]);
  await step(page, "generic part value", () => row(page, "Value", "22k", box));
  await select(page, ["GR"]);
  await step(page, "generic part parameter", () => row(page, "Tolerance", "5%", box));
  await select(page, ["GR"]);
  await step(page, "generic part package", () => row(page, "Package", "0402", box));
  await select(page, ["GR"]);
  await step(page, "bind a manufacturer part", async () => {
    await page.locator(box).getByRole("button", {name: "Bind to Manufacturer Part…"}).click();
    // A press selects a matching part; Bind binds it.
    const d = page.locator("dialog[open]").last();
    await d.getByRole("option").first().click();
    await d.getByRole("button", {name: "Bind", exact: true}).click();
  });
  await select(page, ["GR"]);
  await step(page, "unbind a manufacturer part", () => page.locator(box).getByRole("button", {name: "Unbind"}).click());
  await select(page, ["GK"]);
  await step(page, "regenerate a generic part", () => page.locator(box).getByRole("button", {name: "Regenerate"}).click());
  await select(page, ["GC"]);
  await step(page, "connector pins per row", () => row(page, "Pins per row", "5", box));
  await select(page, ["GC"]);
  await step(page, "edit a connector", async () => {
    await page.locator(box).getByRole("button", {name: "Edit Connector…"}).click();
    const d = page.locator("dialog[open]").last();
    await d.getByLabel("Mount", {exact: true}).selectOption("smd");
    await d.getByRole("button", {name: "Apply"}).click();
  });
}
async function placeholders(page) {
  await select(page, ["GO"]);
  // A field without an accessible name of its own: the control in the row captioned by the text.
  await step(page, "placeholder field", () => page.evaluate(box => {
    const rows = [...document.querySelectorAll(box + " label, " + box + " .field-row")], r = rows.find(r => r.textContent.includes("Gain bandwidth")), e = r.querySelector("input, select");
    e.value = "10 MHz"; e.dispatchEvent(new Event("change", {bubbles: true}));
  }, box));
  await select(page, ["GO"]);
  await step(page, "placeholder parameters", () => row(page, "Units", "2", box));
  await select(page, ["GO"]);
  await step(page, "resolve a placeholder", async () => {
    await page.locator(box).getByRole("button", {name: "Resolve…"}).click();
    const d = page.locator("dialog[open]").last();
    await d.getByRole("option").first().click();
    await d.getByRole("button", {name: "Apply"}).click();
  });
  await select(page, ["GO"]);
  await step(page, "revert to a placeholder", () => page.locator(box).getByRole("button", {name: "Revert to Placeholder"}).click());
}

// A dynamic connector: placed, given two pins by wires on its edge, then its pins dialog, a part on
// another sheet and Finalise.
async function dynamic(page) {
  await page.evaluate(() => { const h = WaffleNavHost, s = Waffle.sheet("schematic", "Second"); s.id = "second"; h.edit(() => h.project().documents.push(s), "Add sheet", [{doc: s, items: [], fields: true}]); });
  const at = await page.evaluate(() => { const h = WaffleNavHost, r = h.canvas().getBoundingClientRect(), a = h.view().worldToScreen([40, 90]); return [r.left + a[0], r.top + a[1]]; });
  await page.mouse.move(...at);
  await step(page, "place a dynamic connector", () => act(page, "dynamic-connector"));
  await step(page, "wires give a dynamic connector pins", () => page.evaluate(() => {
    const h = WaffleNavHost, d = h.doc(), DS = WaffleDynamicSymbol, part = d.items.find(i => i.kind === "part" && DS.isDynamic(h.project().library.find(x => x.id === i.def)));
    const [x0, y0] = h.project().library.find(x => x.id === part.def).dynamic.body, wires = [2.54, 5.08].map((dy, k) => ({id: "dw" + k, kind: "wire", points: [[part.x + x0 - 10, part.y + y0 + dy], [part.x + x0, part.y + y0 + dy]]}));
    h.edit(() => d.items.push(...wires), "Wires", wires);
    h.select([part.id]);
  }));
  await act(page, "dynamic-connector-pins");
  const pins = page.getByRole("dialog", {name: /^Dynamic connector pins · /});
  await step(page, "name a dynamic connector pin", () => pins.getByLabel("Name of pin 1").evaluate(i => { i.value = "TX"; i.dispatchEvent(new Event("change")); }));
  // The moves are row actions: they show on the row under the pointer.
  await step(page, "renumber a dynamic connector pin", async () => { await pins.locator("tbody tr").first().hover(); await pins.getByLabel("Move down pin 1").click(); });
  await step(page, "dynamic connector header rows", () => pins.getByRole("checkbox", {name: "Two-row header footprint"}).click());
  await step(page, "dynamic connector part on another sheet", async () => {
    await pins.getByRole("button", {name: "Add part on another sheet…"}).click();
    const add = page.locator("dialog[open]").last();
    await add.getByRole("button", {name: "Add part", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.doc().id === "second");
  });
  await page.evaluate(() => { const h = WaffleNavHost, DS = WaffleDynamicSymbol; h.selectDocument("sheet"); h.select([h.doc().items.find(i => i.kind === "part" && DS.isDynamic(h.project().library.find(x => x.id === i.def))).id]); });
  // Finalise, also saved to a library: the frozen definition in one step, its library link in the next.
  await step(page, "finalise a dynamic connector", async () => {
    await act(page, "dynamic-connector-finalise");
    const d = page.locator("dialog[open]").last();
    await d.getByRole("checkbox", {name: "Also save it to a library"}).check();
    await d.getByRole("button", {name: "Finalise"}).click();
  }, {steps: 2});
}

// A library source: a component added from it, then updated from it after the source's copy changed
// (every placed part, then only one designator, which takes the update as a separate definition).
async function sources(page) {
  const dock = page.locator(".panel-library"), source = dock.locator("select[aria-label='Library source']");
  await page.locator(DOCK.search).fill("");
  await source.selectOption("lib1");
  await dock.locator(".lib-row").filter({hasText: "Source cap"}).first().click();
  await step(page, "add a component from a library source", () => dock.getByRole("button", {name: "Add to project"}).click());
  // Two parts of it on the sheet, one wired; the source's copy then moves a pin and changes its value.
  const change = (rev, dy) => page.evaluate(([rev, dy]) => {
    const h = WaffleNavHost, p = h.project(), all = WaffleLibrary.sourceStore.list(), a = all[0].defs[0];
    a.rev = rev; a.value = rev + "n"; a.symbol.pins[0].y += dy;
    if (!WaffleLibrary.sourceStore.save(all)) throw Error("The library source could not be stored.");
    WaffleUndoStore.record(p);
  }, [rev, dy]);
  await page.evaluate(() => {
    const A = Waffle, h = WaffleNavHost, p = h.project(), s = p.documents.find(d => d.id === "sheet"), def = p.library.find(d => d.name === "Source cap");
    const parts = [["SC1", "C8", 60], ["SC2", "C9", 80]].map(([id, ref, y]) => ({id, kind: "part", ref, def: def.id, value: def.value, x: 0, y, angle: 0, pinNets: {}}));
    const pin = A.pins(parts[0], def, "schematic")[0].at, wire = {id: "scw", kind: "wire", points: [[pin[0] - 10, pin[1]], pin]};
    h.edit(() => s.items.push(...parts, wire), "Parts", [{doc: s, items: [...parts, wire]}]);
  });
  const review = async button => {
    await source.selectOption("project");
    await dock.locator(".lib-row").filter({hasText: "Source cap"}).first().click();
    await dock.getByRole("button", {name: /^Review/}).first().click();
    const d = page.locator("dialog[open]").last();
    if (button === "Update selected designators") { const boxes = d.locator(".ld-refs input[type=checkbox]"); for (let i = 1; i < await boxes.count(); i++) await boxes.nth(i).uncheck(); }
    await d.getByRole("button", {name: button}).click();
  };
  await change(2, 2.54);
  await step(page, "update a component from its library", () => review("Update all designators"));
  await change(3, 2.54);
  const split = await step(page, "update one designator from the library", () => review("Update selected designators"));
  assert.equal(JSON.parse(split.after.json).library.length, JSON.parse(split.before.json).library.length + 1, "the designator takes the update as a separate definition");
}

// The dock's dialogs: a family saved and ungrouped, a package added, a component saved to a library
// source, the editors' Save, and 3D models stored once.
async function dockDialogs(page) {
  const dock = page.locator(".panel-library"), top = () => page.locator("dialog[open]").last();
  const command = async item => { await dock.locator("button[aria-label='Library commands']").click(); await page.getByRole("menuitem").filter({hasText: item}).last().click(); };
  await dock.locator("select[aria-label='Library source']").selectOption("project");
  await choose(page, DOCK, "Capacitor");
  await step(page, "save a component family", async () => {
    await more(page, DOCK, /^Group component/);
    await top().getByLabel("Family name").fill("Passives");
    await top().getByLabel("Component", {exact: true}).selectOption({index: 1});
    await top().getByRole("button", {name: "Add", exact: true}).click();
    await top().getByRole("button", {name: "Save family"}).click();
  });
  await choose(page, DOCK, "Capacitor");
  await step(page, "add a package to a component", async () => {
    await more(page, DOCK, /^Add package/);
    await top().getByRole("listbox", {name: "Footprints"}).getByRole("option").first().click();
    await top().getByLabel("Component name").fill("Capacitor large");
    await top().getByRole("button", {name: "Add package"}).click();
  });
  await choose(page, DOCK, "Capacitor");
  await step(page, "save a component to a library", async () => {
    await more(page, DOCK, /^Save to library/);
    await top().getByRole("button", {name: "Save and export…"}).click();
    await page.waitForFunction(() => !!WaffleNavHost.project().library.find(d => d.id === "std-c").libraryRef);
  });
  await choose(page, DOCK, "Capacitor");
  await step(page, "save from the symbol editor", async () => {
    await more(page, DOCK, /^Edit symbol/);
    const editor = page.locator("dialog[open]").filter({has: page.locator("canvas[aria-label='Symbol canvas']")});
    const name = editor.getByLabel("Default value"); await name.fill("47n"); await name.dispatchEvent("change");
    await editor.locator("button").filter({hasText: /^Save(?! and)/}).last().evaluate(b => b.click());
  });
  await choose(page, DOCK, "Capacitor");
  await step(page, "save from the footprint editor", async () => {
    await more(page, DOCK, /^Edit footprint/);
    const editor = page.locator("dialog[open]").filter({has: page.locator("canvas[aria-label='Footprint canvas']")});
    const value = editor.getByLabel("Value", {exact: true}); await value.fill("68n"); await value.dispatchEvent("change");
    await editor.locator("button").filter({hasText: /^Save(?! and)/}).last().evaluate(b => b.click());
  });
  // Imported library files end in a review; accepting it adds the components.
  await step(page, "import library components", async () => {
    await page.evaluate(async () => {
      const h = WaffleNavHost, UI = await WaffleLazy.need("WaffleLibrarySourcesUI"), def = JSON.parse(JSON.stringify(h.project().library.find(d => d.id === "std-c")));
      def.id = "imported-1"; def.name = "Imported cap"; def.footprint.model3d = {file: "cap.step", stepText: "ISO-10303-21; imported"};
      UI.review({currentProject: () => h.project(), revision: () => h.revision(), edit: h.edit, info: h.info}, {library: [def], report: {paired: 1, symbolOnly: 0, footprintOnly: 0, notes: [], mismatches: []}});
    });
    await top().getByRole("button", {name: /^Add 1 component/}).click();
  });
  // A 3D model embedded in a definition is stored once, in the project.
  await page.evaluate(() => { const h = WaffleNavHost, def = h.project().library.find(d => d.id === "std-r"); h.edit(() => { def.footprint.model3d = {file: "r.step", stepText: "ISO-10303-21; body"}; }, "Model", [{library: [def]}]); });
  await step(page, "store 3D models once", async () => {
    await command(/^Check library/);
    await top().getByRole("button", {name: "Store 3D models once"}).click();
  });
}

// Place › Generic component adds the definition without an undo step of its own and takes it out again when
// placement ends with nothing placed. Neither is a step to undo: each is recorded from its declaration.
async function quickPlace(page) {
  const recorded = async (label, run) => {
    await declared.idle(page);
    const before = await declared.state(page);
    await run();
    const after = await declared.state(page);
    assert.notEqual(after.json, before.json, label + ": changed the project");
    assert.ok(after.scoped > before.scoped && after.full === before.full && after.missed === before.missed, label + ": was recorded from its declaration");
    assert.equal(after.library, before.library, label + ": did not compare the whole library");
    assert.equal(after.steps, before.steps, label + ": no undo step");
    assert.deepEqual(page.declaredErrors, [], label + ": no page error");
  };
  await recorded("generic definition for placement", async () => { await act(page, "generic-inductor"); await page.waitForFunction(() => WaffleNavHost.tool() === "place"); });
  await recorded("unused generic definition dropped", async () => { await page.keyboard.press("Escape"); await act(page, "select"); await page.waitForFunction(() => !WaffleNavHost.project().library.some(d => d.generic?.family === "inductor")); });
}

// A part on the board: its own rows write the part.
async function boardRows(page) {
  await page.evaluate(() => { const h = WaffleNavHost; h.selectDocument("board"); h.setTool("select"); });
  await select(page, ["br"]);
  await step(page, "board part designator shown", () => row(page, "Show designator"));
  await select(page, ["br"]);
  await step(page, "board part 3D height", () => row(page, "3D height", "2mm"));
  await page.evaluate(() => WaffleNavHost.selectDocument("sheet"));
}

// Saving an edited definition (the symbol and footprint editors, the wizards): the library, and the
// placed parts with the wires that follow a pin that moved.
async function saves(page) {
  await step(page, "save a symbol whose pin moved", () => page.evaluate(() => {
    const h = WaffleNavHost, def = JSON.parse(JSON.stringify(h.project().library.find(d => d.id === "std-r")));
    const pin = def.symbol.pins[0]; pin.y += 2.54;
    if (!WaffleLibraryPanelUI.commitDef({currentProject: () => h.project(), edit: h.edit, info: h.info}, def)) throw Error("The definition was not saved.");
  }));
  await step(page, "save a new definition", () => page.evaluate(() => {
    const h = WaffleNavHost, def = JSON.parse(JSON.stringify(h.project().library.find(d => d.id === "std-c")));
    def.id = "saved-new"; def.name = "Saved new";
    if (!WaffleLibraryPanelUI.commitDef({currentProject: () => h.project(), edit: h.edit, info: h.info}, def)) throw Error("The definition was not saved.");
  }));
}

async function test(browser) {
  const page = await open(browser, {setup});
  try {
    await partRows(page);
    await dialogs(page);
    // The Library dock takes the place of Properties.
    await act(page, "library-panel");
    await page.locator(".panel-library .lib-row").first().waitFor();
    await components(page, DOCK);
    await footprints(page, DOCK);
    await gates(page);
    await saves(page);
    await sources(page);
    await dockDialogs(page);
  } finally { await page.close(); }
  const parts = await open(browser, {setup: genericSetup});
  try {
    await generics(parts);
    await placeholders(parts);
    await dynamic(parts);
    await quickPlace(parts);
    await boardRows(parts);
  } finally { await parts.close(); }
  // The Library tab runs the same edits through its own code.
  const tab = await open(browser, {setup});
  try {
    await tab.evaluate(async () => { await WaffleLazy.need("WaffleLibrary"); WaffleNavHost.act("library-workspace"); });
    await tab.locator(TAB.rows).first().waitFor();
    await components(tab, TAB);
    await footprints(tab, TAB);
    await tab.locator(".lib-ws-side").getByText("Shared").first().click();
    await tab.locator(TAB.rows).filter({hasText: "Source cap"}).first().click();
    await step(tab, "Library tab: add a component from a library source", () => tab.locator(TAB.panel).getByRole("button", {name: "Add to project"}).click());
  } finally { await page.close(); }
}
module.exports = test;
if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})})
    .then(async browser => { try { await test(browser); console.log("ok - declared library edits"); } finally { await browser.close(); } })
    .catch(e => { console.error(e); process.exit(1); });
}
