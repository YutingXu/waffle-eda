"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const {assertLauncher} = require("./dialog-geometry.cjs");

function cases(page) {
  const outcomes = [];
  const dialog = name => page.getByRole("dialog", {name, exact:typeof name === "string"});
  const button = (scope, name) => scope.getByRole("button", {name, exact:typeof name === "string"});
  const panel = page.locator(".panel-library:visible");
  const source = panel.getByRole("combobox", {name:"Library source", exact:true});
  const add = (name, open) => outcomes.push({name, open});
  // The Library's menus: its sources ("Add library"), its commands ("Library commands") and the selected
  // component's actions ("More component actions" in the detail).
  async function menu(trigger, name) {
    await trigger.click();
    await page.getByRole("menuitem", {name, exact:typeof name === "string"}).click();
  }
  const addLibrary = name => menu(button(panel, "Add library"), name);
  const libraryCommand = name => menu(button(panel, "Library commands"), name);
  const componentCommand = name => menu(button(panel.locator(".lib-detail"), "More component actions"), name);

  async function action(action) {
    await page.evaluate(async action => {
      const host = WaffleNavHost;
      const dependencies = WaffleLazy.forAction(action, host.doc().kind);
      if (dependencies) await WaffleLazy.need(dependencies);
      host.act(action);
    }, action);
  }

  async function schematic() {
    const selected = await page.evaluate(async () => {
      const host = WaffleNavHost, sheet = host.documentRefs().find(d => d.kind === "schematic");
      await host.selectDocument(sheet.id);
      host.select([]);
      return host.doc().kind;
    });
    assert.equal(selected, "schematic");
  }

  async function placeFixture(kind) {
    await schematic();
    return page.evaluate(async kind => {
      await WaffleLazy.need("WaffleGenericPartsUI");
      const host = WaffleNavHost, project = host.project(), sheet = host.doc(), at = [76.2, 38.1];
      let part;
      host.edit(() => {
        if (kind === "dynamic") part = WaffleDynamicSymbol.place(project, sheet, at).part;
        else {
          const spec = kind === "connector" ? WaffleConnectorGen.defaults("header")
            : kind === "placeholder" ? {family:"opamp"} : {family:"resistor", value:"10k"};
          const placed = WaffleGenericParts.place(project, sheet, at, spec);
          part = placed.part;
          if (kind === "resistor") {
            const exact = Waffle.clone(placed.def);
            delete exact.generic;
            Object.assign(exact, {id:Waffle.id(), name:"Geometry resistor", value:part.value, parameters:{Manufacturer:"Fixture", MPN:"GEOMETRY-R"}});
            project.library.push(exact);
          }
        }
      }, "Place library geometry fixture");
      host.select([part.id], part.id);
      return part.ref;
    }, kind);
  }

  async function library(id = "project") {
    if (!await panel.isVisible()) await action("library-panel");
    await source.waitFor();
    if (await source.inputValue() !== id) await source.selectOption(id);
    return panel;
  }

  async function selectDefinition(id, name) {
    await library();
    await panel.getByLabel("Search the library", {exact:true}).fill(name);
    await panel.locator(`.lib-row[data-def="${id}"]`).click();
    await panel.locator(".lib-detail-title").getByText(name, {exact:true}).waitFor();
  }

  async function linkedComponent() {
    return page.evaluate(async () => {
      await WaffleLazy.need("WaffleLibrary");
      const host = WaffleNavHost, project = host.project();
      const base = {...Waffle.clone(WaffleParts.catalogue.find(d => d.id === "std-r")),
        id:"geometry-source-resistor", name:"Geometry linked resistor", rev:1};
      const existing = project.library.find(def => def.libraryRef?.library === "geometry-source");
      if (existing) return {id:existing.id, name:existing.name};
      const lib = {id:"geometry-source", name:"Geometry library", path:"Geometry.atrlib", defs:[base]};
      let copy;
      host.edit(() => {
        copy = WaffleLibrary.addFromLibrary(lib, base, project);
        const older = WaffleLibrary.fromLibrary(lib, base, project);
        older.name = "Earlier geometry resistor";
        project.library.push(older);
      }, "Add library revision fixtures");
      lib.defs = [{...base, rev:2, value:"22 kΩ", footprint:{...base.footprint,
        pads:base.footprint.pads.map(pad => ({...pad, w:pad.w + .1}))}}];
      const sources = WaffleLibrary.sourceStore.list();
      sources.push(lib);
      if (!WaffleLibrary.sourceStore.save(sources)) throw Error("Could not register the portable library.");
      return {id:copy.id, name:copy.name};
    });
  }

  async function group() {
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleGroupLibraryUI");
      const id = "geometry-group";
      await WaffleGroupLocal.restore();
      if (WaffleGroupLocal.current(id)) return;
      const host = WaffleNavHost, project = host.project(), author = await WaffleGroupLocal.member("Geometry reviewer");
      const def = project.library.find(d => d.id === "std-r");
      host.edit(() => WaffleNetIntentIndex.setConventions(project, conventions => {
        conventions.stems = {...conventions.stems, rail:["GEOMETRY_RAIL"]};
      }), "Set geometry naming convention");
      await WaffleGroupLocal.edit({id, name:"Geometry group library"}, async group => {
        const revision = await group.propose(def, {author, project, note:"Review the geometry bench component"});
        await group.decide(group.preview(revision.key), "approved", author);
        await group.propose({...def, value:"15 kΩ"}, {author, project, parents:[revision.key], note:"Resistor value revision"});
      });
    });
    await library();
    await addLibrary("Group library…");
    const target = dialog("Group library");
    await target.getByLabel("Display name", {exact:true}).fill("Geometry reviewer");
    await button(target, "Propose revision…").waitFor();
    return target;
  }

  add("Place Generic Component with resistor fields", async () => {
    await schematic();
    await action("generic-part");
    await dialog("Place generic component").getByRole("combobox", {name:"Package", exact:true}).waitFor();
  });
  add("Connector Generator for a new header", async () => {
    await schematic();
    await action("generic-connector");
    await button(dialog("Connector and header generator"), "Place").waitFor();
  });
  add("Connector Generator for a placed header", async () => {
    const ref = await placeFixture("connector");
    await button(page.locator("#inspector"), "Edit connector…").click();
    await dialog("Edit connector " + ref).getByText("Every pin keeps its connections", {exact:false}).waitFor();
  });
  add("Bind a placed resistor to a manufacturer part", async () => {
    const ref = await placeFixture("resistor");
    await action("generic-bind");
    const list = dialog("Bind " + ref + " to a manufacturer part").getByRole("listbox", {name:"Matching parts"});
    await list.getByRole("option", {name:/GEOMETRY-R/}).waitFor();
  });
  add("Finalise a dynamic connector with library destination", async () => {
    const ref = await placeFixture("dynamic");
    await action("dynamic-connector-finalise");
    const target = dialog("Finalise " + ref);
    await target.getByRole("checkbox", {name:/Also save it to a library/}).check();
    await target.getByRole("combobox", {name:"Library", exact:true}).waitFor();
  });
  add("Add another part of a dynamic connector", async () => {
    const ref = await placeFixture("dynamic");
    await action("dynamic-connector-add-part");
    await dialog("Add a part of " + ref).getByRole("combobox", {name:"Sheet", exact:true}).waitFor();
  });

  add("Group library with a signed revision history", group);
  add("Propose a group component revision", async () => {
    await button(await group(), "Propose revision…").click();
    await dialog("Propose a component revision").getByLabel("Project component", {exact:true}).waitFor();
  });
  add("Propose project naming conventions to a group", async () => {
    await button(await group(), "Propose naming conventions…").click();
    await dialog("Propose naming conventions").getByText("GEOMETRY_RAIL", {exact:true}).waitFor();
  });
  // A row's actions show on hover, focus and selection (the library row rule).
  async function rowAction(row, name) {
    await row.hover();
    await button(row, name).click();
  }
  add("Review a pending group revision", async () => {
    await rowAction((await group()).getByRole("listitem").filter({hasText:"Resistor value revision"}).first(), "Review…");
    await dialog(/^Review proposal · /).locator("svg.ld-svg").first().waitFor();
  });
  add("Review a group component revision from history", async () => {
    await rowAction((await group()).getByRole("listitem").filter({hasText:/Approved by/}).first(), "View…");
    await dialog(/^Component history · /).locator("svg.ld-svg").first().waitFor();
  });

  add("Review a library component revision", async () => {
    const {name} = await linkedComponent();
    await library("geometry-source");
    await panel.getByLabel("Search the library", {exact:true}).fill(name);
    await panel.locator('.lib-row[data-def="geometry-source-resistor"]').click();
    await componentCommand(/^Update project \(/);
    await dialog("Update Geometry linked resistor").locator("svg.ld-svg").first().waitFor();
  });
  add("Update placed parts with a linked older library copy", async () => {
    const {id, name} = await linkedComponent();
    await selectDefinition(id, name);
    await componentCommand("Update placed parts");
    await dialog("Update parts from " + name).getByRole("checkbox", {name:/Earlier geometry resistor/}).waitFor();
  });
  add("Check the project library", async () => {
    await library();
    await libraryCommand("Check library…");
    await dialog("Check project library").getByRole("status").filter({hasText:/ in \d+ components?$/}).waitFor();
  });
  add("Check a registered portable library", async () => {
    await linkedComponent();
    await library("geometry-source");
    await libraryCommand("Check library…");
    await dialog("Check Geometry library").getByRole("status").filter({hasText:/ in \d+ components?$/}).waitFor();
  });
  add("Check a folder library while its native entries load", async () => {
    const sourceId = await page.evaluate(async () => {
      await WaffleLazy.need("WaffleLibrarySourcesUI");
      const store = WaffleLibrarySources;
      const definition = WaffleParts.catalogue.find(d => d.id === "std-r");
      const record = {id:"geometry-cold-library", name:"Geometry folder library", kind:"files"};
      const provider = store.providers.memory(new Map([["components/geometry.json",
        {data:JSON.stringify(definition), mtime:1}]]));
      const read = provider.read.bind(provider);
      store.addFolder(record);
      const result = await store.scan(record, {provider});
      if (!result.library.defs.some(def => def.stub)) throw Error("The folder library must have an unloaded component.");
      const pending = new Promise(resolve => { window.geometryReleaseLibraryCheck = resolve; });
      provider.read = async name => { await pending; return read(name); };
      return result.library.id;
    });
    await library();
    await panel.getByLabel("Search the library", {exact:true}).fill("Resistor");
    await library(sourceId);
    await libraryCommand("Check library…");
    const target = dialog("Check Geometry folder library");
    await target.getByRole("progressbar", {name:"Checking components"}).waitFor();
    await target.evaluate(d => d.addEventListener("close", () => window.geometryReleaseLibraryCheck(), {once:true}));
  });
  add("Manage component family memberships", async () => {
    await selectDefinition("std-r", "Resistor");
    await componentCommand("Group component…");
    const target = dialog("Component families");
    await target.getByRole("combobox", {name:"Component", exact:true}).selectOption("std-c");
    await button(target, "Add").click();
    await target.getByRole("textbox", {name:/^Chip model for /}).nth(1).waitFor();
  });
  add("Attach a real footprint to an unpaired symbol", async () => {
    const {id, name} = await page.evaluate(() => {
      const id = Waffle.id(), name = "Geometry unpaired symbol";
      const def = {...Waffle.clone(WaffleParts.catalogue.find(d => d.id === "std-r")), id, name};
      delete def.footprint;
      const host = WaffleNavHost;
      host.edit(() => host.project().library.push(def), "Add geometry loose symbol");
      return {id, name};
    });
    await selectDefinition(id, name);
    await componentCommand("Attach footprint…");
    const target = dialog("Attach footprint to " + name);
    await target.getByRole("listbox", {name:"Footprints", exact:true}).locator('[data-key="std-r"]').click();
    await target.getByRole("button", {name:"Attach footprint", exact:true}).waitFor();
  });
  add("Add a package to a library component", async () => {
    await selectDefinition("std-r", "Resistor");
    await componentCommand("Add package…");
    await dialog("Add package to Resistor").getByRole("listbox", {name:"Footprints", exact:true}).waitFor();
  });
  add("Add an alternate footprint to a library component", async () => {
    await selectDefinition("std-r", "Resistor");
    await componentCommand("Add alternate footprint…");
    await dialog(/^Add alternate footprint to /).getByRole("combobox", {name:"Footprint", exact:true}).waitFor();
  });
  add("Save a library component to a new portable library", async () => {
    await selectDefinition("std-r", "Resistor");
    await componentCommand("Save to library…");
    const target = dialog("Save Resistor to a library");
    await target.getByRole("combobox", {name:"Target library", exact:true}).selectOption("@new");
    await target.getByRole("textbox", {name:"New library name", exact:true}).waitFor();
  });
  add("Manage registered library sources", async () => {
    await linkedComponent();
    await action("library-sources");
    await dialog("Library sources").getByRole("option").filter({hasText:"Geometry library"}).waitFor();
  });
  add("Save a library component to a folder", async () => {
    await selectDefinition("std-r", "Resistor");
    await componentCommand("Save to folder…");
    await dialog("Save to folder").getByRole("combobox", {name:"Library", exact:true}).waitFor();
  });
  add("Manage KiCad 3D model folders", async () => {
    await action("library-sources");
    await button(dialog("Library sources"), "KiCad 3D model folders…").click();
    await dialog("KiCad 3D model folders").waitFor();
  });
  add("Import a real KiCad library symbol", async () => {
    await library();
    const chooser = page.waitForEvent("filechooser");
    await addLibrary("Import library files…");
    await (await chooser).setFiles(path.join(__dirname, "../fixtures/kicad/Lab_Amp.kicad_sym"));
    await dialog("Import library components").locator("table tbody tr").first().waitFor();
  });
  add("Choose whether to download the KiCad libraries", async () => {
    await library();
    await addLibrary("Get KiCad libraries…");
    await button(dialog("Get KiCad libraries"), "Download").waitFor();
  });

  add("Place an op-amp placeholder", async () => {
    await schematic();
    await action("generic-placeholder");
    const target = dialog("Place placeholder");
    await target.getByRole("combobox", {name:"Footprint", exact:true}).waitFor();
    // A yes/no parameter is a library checkbox at the start of the value column, not a field stretched across it.
    for (const family of ["LDO regulator", "Op-amp"]) {
      await target.getByRole("radio", {name:family, exact:true}).click();
      const boxes = await target.getByRole("checkbox").evaluateAll(nodes => nodes.map(node => {
        const box = node.getBoundingClientRect();
        return [node.getAttribute("aria-label"), box.width, box.height];
      }));
      assert.ok(boxes.length, `The ${family} placeholder has a yes/no parameter.`);
      for (const [name, width, height] of boxes) assert.ok(width === height && width <= 20, `${name} is a ${width} × ${height} px checkbox.`);
    }
  });
  add("Resolve Placeholder before any placeholders are placed", async () => {
    await schematic();
    await action("placeholder-resolve");
    await dialog("Resolve placeholder").getByText(/No unresolved placeholders/).waitFor();
  });
  add("Review replacement for a placed placeholder", async () => {
    const ref = await placeFixture("placeholder");
    await action("placeholder-resolve");
    await dialog(new RegExp("^Resolve " + ref + " · ")).getByRole("option").first().waitFor();
  });
  add("New component in the pin-mapped library editor", async () => {
    await schematic();
    await page.evaluate(async () => {
      const editor = await WaffleLazy.need("WaffleLibraryEditor"), host = WaffleNavHost;
      editor.open({library:host.project().library, target:"schematic",
        commit:def => host.edit(() => host.project().library.push(def), "Add pin-mapped component")});
    });
    const target = dialog("New component");
    await target.getByRole("combobox", {name:"Start from", exact:true}).selectOption("std-r");
    await target.getByRole("button", {name:"Add to library", exact:true}).waitFor();
  });
  add("Symbol wizard with a parsed pin table", async () => {
    await schematic();
    await action("symbol-wizard");
    const target = dialog("Symbol wizard");
    await target.getByRole("textbox", {name:"Pin table", exact:true}).fill("1 VDD power\n2 OUT output\n3 GND power");
    await target.locator(".sw-pins tbody tr").first().waitFor();
  });
  // The parameter filters popover, from the docked panel's Filters chip and from a facet chip in the Library tab.
  add("Filter the Library panel by parameter", async () => {
    await library();
    await button(panel, "Filters").click();
    await dialog("Filters").locator("input,button").first().waitFor();
  });
  const workspace = page.locator("#doc-view-library");
  async function libraryTab() {
    await schematic();
    await action("library-workspace");
    await workspace.getByRole("toolbar", {name:"Library tools", exact:true}).waitFor();
    return workspace;
  }
  const closeLibraryTab = () => page.evaluate(() => WaffleLibraryView.close());
  outcomes.push({name:"Filter the Library tab by package", async open() {
    const size = page.viewportSize();
    // Enough components to fill the table: its low rows are where an inspector that opened on a click would come.
    await schematic();
    await page.evaluate(() => WaffleNavHost.edit(() => {
      const library = WaffleNavHost.project().library, [first] = library;
      for (let i = 0; i < 40; i++) library.push({...Waffle.clone(first), id:"geometry-row-" + i, name:"Row " + i});
    }, "Add components"));
    // The inspector under the table, and beside it.
    for (const width of [size.width, 2000]) {
      await page.setViewportSize({width, height:size.height});
      const tab = await libraryTab(), wrap = tab.locator(".lib-ws-table-wrap");
      await tab.locator(".lib-ws-row").first().waitFor();
      const layout = await tab.evaluate(node => {
        const box = selector => node.querySelector(selector).getBoundingClientRect(), wrap = node.querySelector(".lib-ws-table-wrap");
        return {beside:box(".lib-ws-insp").left >= box(".lib-ws-main").right, cut:wrap.scrollWidth > wrap.clientWidth};
      });
      assert.deepEqual(layout, {beside:width === 2000, cut:false}, `The Library tab's table keeps its columns at ${width} px.`);
      // A click on a low row, at its far end, leaves the row where it is; so a double-click there places the component.
      const area = await wrap.boundingBox(), at = [area.x + area.width - 40, area.y + area.height - 40];
      const under = () => page.evaluate(([x, y]) => document.elementFromPoint(x, y).closest(".lib-ws-row")?.dataset.def, at);
      const def = await under();
      assert.ok(def, "The table is full of rows.");
      await page.mouse.click(...at);
      await tab.locator(".lib-ws-row[aria-selected=true]").waitFor();
      assert.equal(await under(), def, `At ${width} px the clicked row stays under the pointer.`);
      await closeLibraryTab();
      await libraryTab();
      await page.mouse.dblclick(...at);
      await page.waitForFunction(() => WaffleNavHost.tool() === "place");
      assert.equal(await page.evaluate(() => WaffleNavHost.doc().kind), "schematic", "Placing starts on the open sheet.");
      await page.keyboard.press("Escape");
      await closeLibraryTab();
    }
    await page.setViewportSize(size);
    await action("undo");
    await button(await libraryTab(), "Package").click();
    await dialog("Package").locator("input,button").first().waitFor();
  }, finish:closeLibraryTab});
  // The New menu of the Library tab opens each drawing editor in its own editor tab, not as a modal dialog.
  // "New symbol…" also names its shortcut.
  for (const [command, title] of [[/^New symbol…/, "Symbol editor"], [/^New footprint…/, "Footprint editor"]]) {
    outcomes.push({name:`${title} in a Library editor tab`, async open() {
      await menu(button(await libraryTab(), "New"), command);
      const target = page.locator(`.lib-editor-surface[open][aria-label="${title}"]`);
      await target.waitFor();
      assert.equal(await target.evaluate(node => node.matches(":modal")), false, `The ${title} tab is not modal.`);
      await assertLauncher(target);
      // The tab's footer has the dialog's groups and no Cancel (the tab's × closes it): Save and place, then Save,
      // the one primary, at the end; the tab names the editor, so the surface has no head of its own.
      const row = await target.evaluate(node => ({
        head:!!node.querySelector(":scope > header"),
        buttons:[...node.querySelectorAll(":scope > .ui-split-foot > .ui-split-foot-end > button")].map(b => ({label:b.textContent.trim(), variant:b.dataset.variant}))}));
      assert.equal(row.head, false, `The ${title} tab has no head row.`);
      assert.deepEqual(row.buttons, [{label:"Save and place", variant:"secondary"}, {label:"Save", variant:"primary"}], `The ${title} tab ends Save and place · Save.`);
      if (title === "Symbol editor") {
        // The pin table's fields and selects only exist once the symbol has a pin.
        await target.getByRole("tab", {name:"Pins", exact:true}).click();
        await button(target, "Add pin").click();
        await target.getByRole("combobox", {name:"Type of pin 1", exact:true}).waitFor();
      }
      // Closing a changed editor tab asks the app's save question; Cancel keeps the tab and its change.
      await target.evaluate(node => { const e = node.editor; e.change(() => { (e.meta || e.draft).value = "Changed"; }); node.requestClose(); });
      const question = dialog(/^Save changes to “.+” before closing\?$/);
      assert.deepEqual(await question.locator(".ui-split-foot-end button, .work-actions button").allTextContents(), ["Don’t save", "Cancel", "Save"]);
      await button(question, "Cancel").click();
      await question.waitFor({state:"detached"});
      assert.equal(await target.evaluate(node => node.open && node.unsaved()), true, `Cancel keeps the changed ${title} tab.`);
    }, async finish() {
      await page.evaluate(() => document.querySelector(".lib-editor-surface[open]")?.close()); // drops the change
      await closeLibraryTab();
    }});
  }
  add("Add components to a library without an Altium project", async () => {
    await action("library-harvest");
    await dialog("Add components to a library").getByText("No Altium project", {exact:true}).waitFor();
  });
  // Last: it opens another project.
  add("Add an Altium project's components to a library", async () => {
    await page.evaluate(() => {
      const input = Object.assign(document.createElement("input"), {type:"file", multiple:true, id:"geometry-altium-files", hidden:true});
      document.body.append(input);
    });
    const dir = path.join(__dirname, "../fixtures/altium/pidp11-io-expander");
    await page.locator("#geometry-altium-files").setInputFiles(["PCB-PiDP11IOExpander.PrjPcb", "PiDP11IOExpander.SchDoc", "PiDP11IOExpander.PcbDoc"].map(name => path.join(dir, name)));
    await page.evaluate(() => { window.geometryAltium = WaffleNavHost.openFiles([...document.getElementById("geometry-altium-files").files]); });
    const report = page.locator(".import-report:visible"), here = button(dialog("Open project"), "Open here");
    // The import itself takes about 5 s on a slow machine, the time that a dialog has to open.
    await report.or(here).first().waitFor({timeout:20000});
    if (await here.isVisible()) await here.click();
    await report.waitFor({timeout:20000});
    await page.evaluate(() => document.getElementById("geometry-altium-files").remove());
    await action("library-harvest");
    await dialog("Add components to a library").locator("tbody tr").first().waitFor();
  });
  return outcomes;
}

module.exports = {cases};
