"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const geometry = require("../support/dialog-geometry.cjs");
const {windowPanel, showPanel, closeTab} = require("../support/window-panels.cjs");
const {assertPanelCoverage, fieldCoverage} = require("../support/field-coverage.cjs");

const app = pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href;
const profiles = [
  {theme:"light", width:1440, height:900},
  {theme:"dark", width:1280, height:800},
  {theme:"light", width:1280, height:800, touch:true},
];

async function changeDocument(page, kind, items = []) {
  await page.evaluate(({kind,items}) => {
    const host = WaffleNavHost, design = host.project().documents.find(d => d.kind === kind);
    if (!design) throw Error(`The demo has no ${kind}.`);
    host.selectDocument(design.id);
    const ids = items.map((match, index) => {
      const results = design.items.filter(item => typeof match === "string" ? item.kind === match :
        Object.entries(match).every(([key,value]) => item[key] === value));
      const item = results[items.slice(0,index).filter(previous => previous === match).length];
      if (!item) throw Error(`The ${kind} demo lacks a requested item: ${JSON.stringify(match)}.`);
      return item.id;
    });
    host.select(ids);
    // Properties follows the selection in the animation frame; bring it now.
    host.flushChrome?.();
  }, {kind,items});
}

function openAction(page, action) {
  return page.evaluate(action => WaffleNavHost.act(action), action);
}

async function populateDrawings(page) {
  await page.evaluate(async () => {
    await WaffleLazy.need(["WaffleDrawing","WafflePanel"]);
    const host = WaffleNavHost, project = structuredClone(host.project());
    const board = project.documents.find(doc => doc.kind === "pcb");
    project.documents.push(WaffleDrawing.create(project,{board:board.id,preset:"fabrication"}),
      WafflePanel.create(project,{board:board.id}));
    await host.replaceProject(project,{force:true,dirty:false});
  });
}

async function panelCell(page) {
  await changeDocument(page,"panel");
  await page.waitForFunction(() => {
    const host = WaffleNavHost;
    return host.doc().kind === "panel" && host.canvas().getBoundingClientRect().width > 0 &&
      globalThis.WafflePanelUI?.state.G?.instances?.length > 0;
  });
  const point = await page.evaluate(() => {
    const host = WaffleNavHost, canvas = host.canvas(), view = host.view();
    const box = WafflePanelUI.state.G.instances[0].box, rect = canvas.getBoundingClientRect();
    const [x,y] = view.worldToScreen([(box[0]+box[2])/2,(box[1]+box[3])/2]);
    return [x+rect.left,y+rect.top];
  });
  // Preview's basic touch canvas pans. Pick the cell with the regular pointer handler
  // on coarse contexts too, while measuring the touch layout of its real Properties.
  await page.mouse.click(...point);
}

async function surfaces(page, sample, profile) {
  const click = control => profile.touch ? control.tap() : control.click();
  const welcome = page.locator("dialog.sp-dialog[open]");
  await click(welcome.getByRole("button",{name:"All templates…",exact:true}));
  await sample("Welcome · template project name",welcome.locator(".sp-template-section"),["Project name"]);
  await click(welcome.locator("[data-start-action=demo]"));
  await page.waitForFunction(() => !!globalThis.WaffleNavHost && WaffleNavHost.doc().kind === "pcb");
  await page.evaluate(() => WaffleLazy.need("WafflePartInspector"));

  const inspector = page.locator("#inspector");
  await inspector.getByRole("combobox",{name:"Component class filter"}).waitFor();
  await sample("PCB · document Properties",inspector,[{control:"Component class filter",mode:"stacked"}],"properties");
  await changeDocument(page,"pcb",["part"]);
  // Side is a segmented control (no text field); Height keeps its name "3D height (mm)".
  await inspector.getByRole("group",{name:"Side",exact:true}).waitFor();
  await sample("PCB · placed component",inspector,["Designator",/^Rotation/,/^3D height/]);
  await changeDocument(page,"pcb",["track"]);
  await sample("PCB · copper track",inspector,[/^Width/,"Layer","Net",/^Solder mask expansion/]);
  await changeDocument(page,"pcb",["track","track"]);
  await sample("PCB · multiple copper tracks",inspector,[/^Width/,"Layer"]);
  await changeDocument(page,"pcb");
  await click(page.locator("#tools [data-action=route]"));
  await inspector.getByLabel("Copper layer").waitFor();
  await sample("PCB · routing tool options",inspector,["Copper layer",/^Width/]);
  await page.keyboard.press("Escape");
  await click(page.locator(".statusbar .status-snap[data-scope=pcb]"));
  const snap = page.locator(".pcb-edit-snap-pop");
  await sample("PCB · Snap options popover",snap,["Snap distance in pixels"]);
  await page.keyboard.press("Escape");
  await snap.waitFor({state:"hidden"});

  // The longest status message: a tool's whole instruction.
  await openAction(page,"board-cutout-poly");
  await page.waitForFunction(() => /Click to add vertices/.test(document.querySelector("#status").textContent));
  await sample("Workbench · status bar",page.locator(".statusbar"),[]);
  await page.keyboard.press("Escape");

  await openAction(page,"view-config");
  const view = page.getByRole("dialog",{name:"View configuration",exact:true});
  await click(view.getByRole("tab",{name:"View options"}));
  await sample("PCB · View configuration",view,["Tracks","Pads","Vias","Polygons"]);
  await click(view.getByRole("button",{name:"Close View configuration"}));
  await view.waitFor({state:"hidden"});

  const appbar = page.locator(".appbar");
  await sample("Workbench · menu bar",appbar,[]);
  await sample("Dock · Projects",page.locator(".panel-projects:visible"),[],"projects");
  await showPanel(page,"components",{touch:profile.touch});
  await sample("Dock · Components",page.locator(".panel-components:visible"),[],"components");
  await showPanel(page,"properties",{touch:profile.touch});
  const editMenu = appbar.locator('details[data-menu="edit"]');
  await click(editMenu.locator("summary"));
  const commands = editMenu.locator(":scope > .menu-items");
  await commands.getByRole("menuitem",{name:/Undo/}).waitFor();
  await sample("Workbench · open Edit menu",commands,[]);
  await page.keyboard.press("Escape");
  await sample("Workbench · PCB Active Bar and layers",page.locator("#editor-area"),[]);

  const library = page.locator(".panel-library:visible");
  await windowPanel(page,"library",{touch:profile.touch});
  await library.getByRole("searchbox").waitFor();
  await sample("Dock · Library search and source",library,[
    {control:"Search the library",mode:"standalone"},{control:"Library source",mode:"standalone"},
  ],"library");
  for (const [editor, trigger, fields] of [
    ["Symbol editor","New symbol…",["Name","Prefix"]],
    // #322 moved the footprint's height into its 3D bodies section as "Default height".
    ["Footprint editor","New footprint…",["Name",{control:"Drawing layer",mode:"stacked"},{control:"Default height",mode:"compound"}]],
  ]) {
    // New symbol… and New footprint… are in the Library's "Library commands" menu.
    await click(library.getByRole("button",{name:"Library commands",exact:true}));
    // New symbol… also names its shortcut, so match the start of the item's name.
    await click(page.getByRole("menuitem",{name:new RegExp("^" + trigger)}));
    const window = page.getByRole("dialog",{name:editor,exact:false});
    await sample(editor + " · Properties and toolbar",window,fields);
    await page.keyboard.press("Escape");
    await window.waitFor({state:"hidden"});
  }
  // A closable dock tab takes over its panel header's Close (dock.css): close with the tab's ×.
  await closeTab(page,"library",{touch:profile.touch});
  await library.waitFor({state:"hidden"});

  // The class picker appears only on a classified board. Comfortable density raises its compact field to 24 px.
  await page.evaluate(async () => {
    const rules = await WaffleLazy.need("WaffleRules"), host = WaffleNavHost, board = rules.create();
    board.netClasses = {Power:["GND"]};
    rules.store(host.doc(),host.project(),board);
    WaffleTheme.set({density:"comfortable"});
  });
  await windowPanel(page,"nets",{touch:profile.touch});
  const nets = page.locator(".panel-nets:visible");
  await sample("Dock · Nets",nets,[{control:/Filter|Search/,mode:"standalone"},"Net class"],"nets");
  await page.evaluate(() => WaffleTheme.set({density:"default"}));
  await closeTab(page,"nets",{touch:profile.touch});
  await openAction(page,"signals-panel");
  const signals = page.locator(".panel-signals:visible");
  await sample("Dock · Signals",signals,[
    {control:"Filter signals",mode:"standalone"},{control:"Show",mode:"standalone"},
  ],"signals");
  // The form opens above a list that is long and scrolled to its end.
  await page.evaluate(() => {
    const host = WaffleNavHost;
    host.edit(() => { for (let i = 0; i < 40; i++) WaffleSignalsPanel.actions.newSignal(host.project(), host.doc(), {name:"SIG" + i, nets:["SIG" + i]}); }, "Add signals");
  });
  await signals.locator(".sig-row").nth(39).scrollIntoViewIfNeeded();
  await click(signals.getByRole("button",{name:"Create from nets…"}));
  await signals.locator(".sig-create").waitFor();
  assert.ok(await signals.evaluate(panel => panel.querySelector(".sig-create").getBoundingClientRect().top >= panel.querySelector(".sig-actions").getBoundingClientRect().bottom - 1),
    "Create from nets opens its form in view, under its button");
  await sample("Dock · Signals create from nets",signals,["Name"]);
  await closeTab(page,"signals",{touch:profile.touch});

  for (const {id, action, selector, fields = [], close = /Close/} of [
    {id:"messages", action:"messages", selector:".msg-panel", fields:[{control:"Filter messages",mode:"standalone"}]},
    {id:"pcb-list", action:"pcb-list", selector:".pl-panel", fields:[{control:"Object kind",mode:"standalone"}]},
    {id:"navigator", action:"navigator-panel", selector:".panel-navp", fields:[{control:"Filter objects",mode:"standalone"}]},
    {id:"filter", action:"query-panel", selector:".panel-query", fields:[{control:"Query expression",mode:"stacked"}]},
    {id:"comments", action:"comments-panel", selector:'.ui-dock-panel[data-dock="comments"]', fields:[{control:"Show comments",mode:"standalone"}]},
    {id:"calculators", action:"calculators", selector:".panel-calc", fields:[{control:"Calculator",mode:"standalone"}]},
    {id:"clipboard", action:"clipboard-panel", selector:'.ui-dock-panel[data-dock="clipboard"]'},
    {id:"scripting", action:"scripting-console", selector:".script-console", fields:[{control:"Script",mode:"standalone"}]},
    {id:"pours", action:"pour-manager", selector:".panel-pours", close:null},
    {id:"mcad", action:"mcad-panel", selector:".panel-mcad"},
    {id:"history", action:"history-panel", selector:'.ui-dock-panel[data-dock="history"]'},
  ]) {
    await openAction(page,action);
    const scope = page.locator(selector + ":visible");
    // Proposed changes from the enclosure's side, for the section with the most actions.
    if (id === "mcad") await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleMCADPanel","WaffleMCADStep"]);
      const parts = WaffleNavHost.doc().items.filter(item => item.kind === "part").slice(0,3).map((part, index) => ({
        ident:{scope:"ATRIUM",number:part.id,version:1}, ref:part.ref, name:part.ref, x:part.x + 1 + index, y:part.y, z:0, angle:part.rotation || 0, side:part.side || "Top"}));
      WaffleMCADPanel.receive({source:"idx",kind:"changes",full:false,parts},"fixture.idx","idx");
    });
    if (id === "scripting") await scope.getByRole("textbox",{name:"Script",exact:true}).fill("// Field alignment fixture\n// No execution");
    await sample("Dock · " + id,scope,fields,id);
    const closeButton = close && scope.getByRole("button",{name:close}).first();
    if (closeButton && await closeButton.isVisible()) await click(closeButton);
    else await openAction(page,action);
    await scope.waitFor({state:"hidden"});
  }
  // Documents family Dock panels (Butter, off by default): open each through its palette command.
  await page.evaluate(async () => {
    const prefs = await WaffleLazy.need("WafflePrefs");
    for (const feature of ["savedViews","slides","datasheets"]) prefs.set("butter." + feature,true);
    await WaffleLazy.need("WaffleButterEditor");
  });
  for (const {id, command, selector} of [
    {id:"views", command:"butter.savedViews.panel", selector:".panel-views"},
    {id:"datasheet", command:"butter.datasheets.reader", selector:".panel-datasheet"},
  ]) {
    // Commands register once the flag's descriptor loads, a turn or more after the preference.
    await page.waitForFunction(name => WaffleKeymap.commands().some(entry => entry.id === name),command);
    await page.evaluate(name => WaffleKeymap.commands().find(entry => entry.id === name).run(),command);
    const scope = page.locator(selector + ":visible");
    await scope.waitFor();
    await sample("Dock · " + id,scope,[],id);
    const closeButton = scope.getByRole("button",{name:/^Close /}).first();
    if (await closeButton.isVisible()) await click(closeButton);
    else await page.evaluate(name => WaffleKeymap.commands().find(entry => entry.id === name).run(),command);
    await scope.waitFor({state:"hidden"});
  }
  await page.evaluate(() => { for (const feature of ["savedViews","slides","datasheets"]) WafflePrefs.set("butter." + feature,false); });
  // Butter Dock panels (Ask AI in the Agent tool, Query, Macros) exist only with their flags. Turn them on, open each
  // through its command, measure it, close it, and turn the flags off again before Properties.
  const butter = {agent:["ai","assist.ask-ai"], "design-query":["query","assist.design-query"], macros:["macros","assist.macros"]};
  await page.evaluate(async flags => {
    for (const [flag] of flags) WafflePrefs.set("butter." + flag, true);
    await WaffleLazy.need("WaffleButterEditor");
  }, Object.values(butter));
  for (const [id, [, command]] of Object.entries(butter)) {
    await page.waitForFunction(command => !!WaffleKeymap.command(command), command);
    await page.evaluate(command => WaffleKeymap.command(command).run(), command);
    const scope = page.locator(`[data-dock-panel="${id}"]:visible`);
    await scope.locator(":is(.intel-body, .agent-body) > *").first().waitFor();
    if (id === "design-query") await scope.getByRole("combobox",{name:"Query"}).fill("resistor where value < 1 kΩ");
    await sample("Dock · " + id,scope,id === "design-query" ? ["Query"] : [],id);
    await scope.evaluate(node => node.querySelector(":scope > :is(.pane-heading, .ui-tool-head) .ui-close").click());
    await scope.waitFor({state:"hidden"});
  }
  await page.evaluate(flags => { for (const [flag] of flags) WafflePrefs.set("butter." + flag, false); }, Object.values(butter));
  await page.evaluate(() => WaffleDock.reveal("properties"));

  await changeDocument(page,"schematic");
  // Properties repaints after the document switch; the board's Class filter must be gone before measuring.
  await page.waitForFunction(() => !document.querySelector('#inspector [data-selection-kind="component-class"]'));
  await sample("Schematic · document Properties",inspector,[]);
  await changeDocument(page,"schematic",["part"]);
  await inspector.getByRole("combobox",{name:"Common parameters"}).waitFor();
  await sample("Schematic · placed component",inspector,["Designator","Comment",/^Rotation/]);
  await changeDocument(page,"schematic",["netlabel"]);
  await sample("Schematic · net label",inspector,["Text",/^X/]);
  // A generic resistor's Properties section stacks its Value caption above the field and its hints
  // (packages/library/generic-parts.css), beside same-row Package and rating rows.
  await page.evaluate(async () => {
    await WaffleLazy.need("WaffleGenericPartsUI");
    const host = WaffleNavHost;
    let part;
    host.edit(() => { part = WaffleGenericParts.place(host.project(),host.doc(),[40,40],{family:"resistor",value:"4k7"}).part; },
      "Place generic resistor");
    host.select([part.id]);
  });
  await inspector.locator(".gp-inspector input[aria-label=Value]").waitFor();
  await sample("Schematic · generic resistor",inspector,[{control:"Value",mode:"stacked"},"Package"]);
  // A property row whose value is a four-row textarea: the caption keeps to the textarea's first line.
  await page.evaluate(() => {
    const host = WaffleNavHost, frame = {id:Waffle.id(), kind:"textframe", x:10, y:10, w:40, h:20,
      text:"Field text fixture\nSecond line\nThird line"};
    host.edit(() => host.doc().items.push(frame), "Place text frame", [frame]);
    host.select([frame.id]);
  });
  await inspector.locator(".ui-prop-row > textarea[aria-label=Text]").waitFor();
  await sample("Schematic · text frame",inspector,[{control:"Text",mode:"multiline"}]);
  await sample("Workbench · schematic Active Bar",page.locator("#tools"),[]);

  await populateDrawings(page);
  await changeDocument(page,"drawing");
  await inspector.getByRole("button",{name:"Add note",exact:true}).waitFor();
  await sample("Drawing · sheet and title block",inspector,[
    "Board","Drawing number","Sheet 1 size",
  ]);
  const notes = inspector.getByRole("listbox",{name:"Notes",exact:true}), existingNotes = await notes.getByRole("option").count();
  await click(inspector.getByRole("button",{name:"Add note",exact:true}));
  // Properties shows the added note in the frame after the edit (the views follow an action in its frame).
  const added = notes.getByRole("option").nth(existingNotes);
  await added.waitFor();
  assert.equal(await added.getAttribute("aria-selected"),"true","the added note is the one shown");
  await sample("Drawing · added note",inspector,[{control:"Text",mode:"stacked"}]);
  // The arrows show another note in the same fields, and nothing here is lost for good: no red.
  await click(notes.getByRole("option").first());
  await page.keyboard.press("ArrowDown");
  assert.equal(await inspector.getByRole("textbox",{name:"Note 2",exact:true}).inputValue(),await page.evaluate(() => WaffleNavHost.doc().drawing.notes[1].text));
  assert.equal(await inspector.locator("[data-variant=danger]").count(),0);
  // The row after a removed one takes its place, chosen and with the keyboard; at the end, the one before.
  const left = await notes.getByRole("option").count();
  for (const [remove, next] of [[2, 2], [left - 1, left - 2]]) {
    await click(notes.getByRole("option").nth(remove - 1));
    await click(inspector.getByRole("button",{name:"Remove note " + remove,exact:true}));
    await notes.getByRole("option").nth(next - 1).and(page.locator(":focus[aria-selected=true]")).waitFor();
  }
  await changeDocument(page,"panel");
  await sample("Panel · document summary",inspector,[]);
  await panelCell(page);
  await inspector.getByRole("combobox",{name:"Board in this cell"}).waitFor();
  await sample("Panel · selected board cell",inspector,["Board in this cell","Rotation of this cell"]);
  await narrowSurfaces(page,sample);
}

// Label layouts that stack their captions above the field only in a narrow window. Same-row centring and its
// cap-height trim stay with the wide layout, so in these windows every caption keeps its own line.
async function narrowSurfaces(page, sample) {
  const size = page.viewportSize();
  const closeDialogs = () => page.evaluate(() => document.querySelectorAll("dialog[open]").forEach(dialog => dialog.close()));
  try {
    // Multichannel is built from prop rows, which keep the caption beside the field at any width.
    await page.setViewportSize({width:600,height:900});
    await changeDocument(page,"schematic");
    await openAction(page,"multichannel");
    await sample("Narrow · Multichannel",page.getByRole("dialog",{name:"Multichannel",exact:true}),["Channel naming"]);
    await closeDialogs();
    // The Rules form (packages/drc/rules-editor.css) stacks in a pane under 280 px: between the docks of the smallest window.
    await page.setViewportSize({width:770,height:900});
    await changeDocument(page,"pcb");
    await openAction(page,"rules");
    const rules = page.locator("dialog.rules-editor[open]");
    await rules.locator("[role=treeitem][aria-level='4']").first().click();
    await sample("Narrow · Rules",rules,[{control:"Rule name",mode:"stacked"},{control:"Severity",mode:"stacked"}]);
    await closeDialogs();
    // The sheet widget editor (packages/widgets/sheet-widgets.css) stacks at 420 px.
    await page.setViewportSize({width:400,height:900});
    await changeDocument(page,"schematic");
    await page.evaluate(async () => {
      const host = WaffleNavHost, editor = await WaffleLazy.need("WaffleSheetWidgetEditor");
      const widget = WaffleSheetWidgets.make("calculator",[12,20]);
      host.edit(() => host.doc().items.push(widget),"Place calculator",[widget]);
      host.select([widget.id],widget.id);
      if (!editor.open(widget.id,host)) throw Error("The sheet widget editor did not open.");
    });
    await sample("Narrow · sheet widget editor",page.locator("dialog.sw-editor[open]"),[{control:"Calculator",mode:"stacked"}]);
    await closeDialogs();
    // Preferences › Appearance following the system shows two theme fields, stacked in a window of 620 px or less.
    await page.setViewportSize({width:390,height:844});
    await page.evaluate(async () => {
      WaffleTheme.set({followSystem:true});
      (await WaffleLazy.need("WafflePrefs")).open("appearance");
    });
    const appearance = page.locator(".prf-dialog[open] .prf-page");
    await appearance.locator("label.thp-field").first().waitFor();
    await sample("Narrow · Preferences Appearance following the system",appearance,[
      {control:"Preferred light theme",mode:"stacked"},{control:"Preferred dark theme",mode:"stacked"},
    ]);
  } finally {
    await closeDialogs();
    await page.evaluate(() => WaffleTheme.set({followSystem:false}));
    await page.setViewportSize(size);
  }
}

async function run(browser) {
  const reports = [], cutRows = [];
  for (const profile of profiles) {
    const {theme,width,height,touch = false} = profile;
    const name = theme + (touch ? " touch" : "");
    const page = await browser.newPage({viewport:{width,height},hasTouch:touch});
    const session = await page.context().newCDPSession(page);
    const errors = [], report = [];
    page.on("pageerror",error => errors.push(error.message));
    page.setDefaultTimeout(5000);
    try {
      await page.goto(app);
      // Measure settled text rather than an intermediate animation frame. This is the real
      // user-selectable Off preference, exercised in each theme and pointer profile.
      await page.evaluate(theme => WaffleTheme.set({preset:theme,followSystem:false,motion:"off"}),theme);
      assert.equal(await page.evaluate(() => matchMedia("(any-pointer:coarse)").matches),touch);
      const probes = [], failures = [];
      const read = scope => geometry.measureFieldText(page,session,scope);
      const cuts = async (title, scope, measured) => {
        const measurements = measured || [...geometry.fieldClipResults(await geometry.fields(page,session,scope)), ...await geometry.cutText(scope)];
        cutRows.push({name:title, measurements});
        failures.push(...geometry.failures(measurements).filter(metric => !geometry.allowedCut("docks",title,metric)).map(item => ({surface:title, ...item})));
      };
      await surfaces(page,async (title, scope, required, panel) => {
        await scope.waitFor();
        const results = await read(scope);
        const {census,metrics} = await fieldCoverage(scope,results);
        for (const expectation of required) {
          const {control,mode} = typeof expectation === "object" && !(expectation instanceof RegExp) ?
            expectation : {control:expectation};
          const matches = result => [result.control,result.label].some(value =>
            control instanceof RegExp ? control.test(value) : value === control);
          assert.ok(results.some(result => matches(result) && (!mode || result.mode === mode) &&
            result.disposition === "measured"),
          `${name} ${title}: expected measured ${String(control)}${mode ? " (" + mode + ")" : ""}; saw ${results.map(row=>row.label + "/" + row.mode).join(", ")}`);
        }
        failures.push(...geometry.failures([...geometry.fieldTextResults(results), ...metrics]).map(item => ({surface:title, ...item})));
        report.push({title,results,panel,census});
        await cuts(title,scope);
        // A narrow window: only whether the panel's text still fits.
        if (panel && name === "light") {
          const resize = async size => {
            await page.setViewportSize(size);
            await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          };
          await resize({width:1024,height:720});
          await cuts(title + " at 1024",scope);
          await resize({width,height});
        }
        // The smallest window: whether the surface can still be used in it.
        if (name === "light") await cuts(title,scope,await geometry.fitMinimum(page,session,scope));
        const row = async expected => (await read(scope)).find(item => item.control === expected || item.label === expected);
        if (title === "PCB · placed component") {
          // Properties rows are library .ui-prop-row grids that centre their cells, so the caption sits on the
          // field's centre. Move the caption's painted text, then the field, to prove the checker rejects
          // a 1px drift either way, in every profile.
          const control = scope.getByRole("textbox",{name:"Designator",exact:true});
          const caption = control.locator("xpath=preceding-sibling::*[1]");
          probes.push(...await geometry.assertFieldTextPerturbations(caption,() => row("Designator"),{move:"caption"}));
          probes.push(...await geometry.assertFieldTextPerturbations(control,() => row("Designator"),{move:"field"}));
        }
        if (name === "light" && title === "PCB · copper track") {
          // A number with its unit inside the field's box: the caption centres on the box, and the unit shares
          // the value's baseline. Moving the caption, the box (with its text and unit) or the unit by 1px must each fail.
          const control = scope.locator(".ui-prop-row > .ui-field-measure > input[aria-label^=\"Width\"]").first();
          const read = () => row("Width");
          assert.equal((await read())?.mode,"compound","the track width carries its unit");
          probes.push(...await geometry.assertFieldTextPerturbations(control.locator("xpath=../../span[1]"),read,{move:"caption"}));
          probes.push(...await geometry.assertFieldTextPerturbations(control.locator("xpath=.."),read,{move:"field"}));
          probes.push(...await geometry.assertFieldTextPerturbations(control.locator("xpath=../span[contains(@class,'ui-field-unit')]"),read,{move:"unit"}));
        }
        if (name === "light" && title === "Schematic · text frame") {
          const caption = scope.locator(".ui-prop-row > textarea[aria-label=Text]").locator("xpath=../span[1]");
          probes.push(...await geometry.assertFieldTextPerturbations(caption,() => row("Text"),{move:"caption"}));
        }
        if (name === "light" && title === "Schematic · generic resistor") {
          // A stacked caption keeps its own line and its row's start: the check rejects one trimmed to its cap
          // height, one given the field's 28 px slot, and one moved off its row's start.
          const caption = scope.locator(".gp-inspector > .gp-field-value > span:first-child");
          const original = await caption.getAttribute("style");
          const stackedFailures = async () => geometry.failures(geometry.fieldTextResults([await row("Value")]))
            .filter(metric => metric.kind.startsWith("stacked caption")).map(metric => metric.kind);
          assert.deepEqual(await stackedFailures(),[],"The Properties Value caption keeps its stacked line");
          try {
            for (const [style, kind] of [
              ["text-box:trim-both cap alphabetic", "stacked caption keeps its line (above)"],
              ["box-sizing:border-box;min-block-size:28px;padding-top:0;align-content:center", "stacked caption keeps its line (above)"],
              ["justify-self:center", "stacked caption starts its row"],
            ]) {
              await caption.evaluate((node, value) => node.setAttribute("style", value), style);
              assert.ok((await stackedFailures()).includes(kind), `${style} must fail: ${kind}`);
              probes.push({label:"Value stacked caption " + style});
            }
          } finally {
            await caption.evaluate((node, value) => value === null ? node.removeAttribute("style") : node.setAttribute("style", value), original);
          }
        }
        if (name === "light" && title === "PCB · View configuration") {
          const control = scope.locator('output[aria-labelledby="vc-opacity-track"]');
          probes.push(...await geometry.assertFieldTextPerturbations(control,() => row("Tracks"),{move:"field"}));
        }
        if (name === "light" && title === "Footprint editor · Properties and toolbar") {
          const caption = scope.getByLabel("Drawing layer",{exact:true}).locator("xpath=../span[1]");
          probes.push(await geometry.assertStackedCaptionPerturbation(caption,() => row("Drawing layer")));
        }
      },profile);
      assert.deepEqual(errors,[],name + " page errors");
      assertPanelCoverage(report,name);
      assert.deepEqual(failures,[],name + " field text and coverage");
      const modes = {}, noValue = {};
      for (const {results,census} of report) {
        for (const row of results) modes[row.mode] = (modes[row.mode] || 0) + 1;
        for (const row of census.unmeasured) noValue[row.family] = (noValue[row.family] || 0) + 1;
      }
      const count = report.filter(entry=>entry.panel).length;
      console.log(`PASS field alignment ${name}: ${report.length} states, ${count} Dock panels, ${JSON.stringify(modes)}; controls without value text ${JSON.stringify(noValue)}; ${probes.length} ±1px caption, field and unit probes rejected`);
      reports.push({profile:name, surfaces:report, probes, modes, noValue});
    } finally {
      await session.detach();
      await page.close();
    }
  }
  assert.deepEqual(geometry.staleCuts("docks",cutRows),[],"no longer cut; remove them from CUT_LEFTOVERS");
  return reports;
}

module.exports = run;

if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  (async () => {
    const browser = await chromium.launch({
      ...(process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"}),
      args:["--allow-file-access-from-files"],
    });
    try { await run(browser); } finally { await browser.close(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
