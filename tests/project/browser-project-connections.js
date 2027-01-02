"use strict";
// Exercise the local edit/decision as one step and the actual roving tree from both editors.
const assert = require("node:assert/strict"), path = require("node:path");
const {pathToFileURL} = require("node:url");
const {openProjectZIP,saveFirstProjectZIP,readProjectZIP} = require("../support/browser-native-project.cjs");
const more = page => page.getByRole("button", {name:/^Project actions for /});
async function scopeItem(page) {
  await more(page).press("Enter");
  return page.getByRole("menu", {name:/^Project actions for /}).getByRole("menuitem", {name:/^Connections: /});
}
async function scopeLabel(page) {
  const item = await scopeItem(page);
  const label = await item.textContent();
  await page.keyboard.press("Escape");
  assert.equal(await more(page).getAttribute("aria-expanded"), "false");
  assert.ok(await more(page).evaluate(trigger => trigger === document.activeElement));
  return label;
}
async function openScope(page) {
  await (await scopeItem(page)).press("Enter");
  assert.equal(await more(page).getAttribute("aria-expanded"), "false");
  return page.getByRole("dialog", {name:"Cross-sheet connections", exact:true});
}
module.exports = async function projectConnections(browser) {
  const page = await browser.newPage({viewport:{width:1320, height:840}}), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(10000);
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name").filter({hasText:"Sensor board"}).waitFor();
    const notice = page.locator("#project-scope-notice");
    assert.equal(await page.locator(".panel-projects").getByText(/^Connections: /).count(), 0);
    const add = page.getByRole("button", {name:"Add to Sensor interface", exact:true});
    await add.press("Enter");
    const addMenu = page.getByRole("menu", {name:"Add to Sensor interface", exact:true});
    assert.equal(await addMenu.getByRole("menuitem", {name:/^Connections: /}).count(), 0);
    await addMenu.getByRole("menuitem", {name:"Add schematic sheet…", exact:true}).press("Enter");
    const newSheet = page.getByRole("dialog", {name:"Add schematic sheet", exact:true});
    await newSheet.locator("input").fill("Projects row test");
    await newSheet.getByRole("button", {name:"Add", exact:true}).click();
    await page.getByRole("treeitem", {name:"Projects row test", exact:true}).waitFor();
    assert.equal(await add.getAttribute("aria-expanded"), "false");
    const documentState = () => page.evaluate(() => {
      const h = WaffleNavHost, compiled = WaffleHierarchy.compileCached(h.project());
      return [compiled.scope, compiled.effective, h.undoSteps().history.length, h.project().documents[0].items.length];
    });
    for (const theme of ["light", "dark"]) {
      const ids = await page.evaluate(async theme => {
        await WaffleLazy.need(["WaffleProjectConnections","WaffleProjectTree","WaffleRules","WaffleUndoStore","WaffleMultichannel","WaffleTheme"]);
        WaffleTheme.setPreset(theme);
        const h = WaffleNavHost, p = Waffle.project("Scope fixture");
        const [top, board] = p.documents, child = Waffle.sheet("schematic", "Filter"); p.documents.push(child);
        WaffleProjectRules.setNetScope(p, "automatic");
        await h.replaceProject(p,{force:true,copy:true,dirty:false});
        return {top:top.id, board:board.id, child:child.id};
      }, theme);
      const baseline = await documentState();
      assert.equal(await scopeLabel(page),"Connections: Automatic → Global");
      assert.equal(await notice.count(),0);
      const dialog = await openScope(page);
      assert.equal(await dialog.locator("input[name=project-net-scope]:checked").inputValue(),"automatic");
      assert.equal(await dialog.getByRole("radio").count(),5); // #334 added Strict-hierarchical
      assert.equal(await dialog.locator(".ui-radio-row .ui-row-detail:not(:empty)").count(),5,"every scope is described"); await dialog.getByRole("button",{name:"Cancel"}).focus();
      await page.keyboard.press("Escape"); await dialog.waitFor({state:"detached"});
      async function addPort() {
        await page.evaluate(() => {
          const h = WaffleNavHost, s = h.project().documents[0];
          h.selectDocument(s.id);
          // The same edit path used by Place > Port, with the known-item journal hint.
          const p = WaffleSchObjects.make("port",[10,20],{text:"CLK", io:"output"});
          h.edit(() => s.items.push(p),"Place port",[{doc:s,items:[p]}]);
        });
        assert.equal(await notice.getByRole("button",{name:"Switch"}).count(), 1);
        assert.equal(await dialog.count(),0);
      }
      await addPort();
      assert.deepEqual(await documentState(), ["global","global",baseline[2]+1,1]);
      await notice.getByRole("button",{name:"Undo edit"}).click();
      assert.deepEqual(await documentState(), baseline); assert.equal(await notice.count(),0);
      await addPort(); await notice.getByRole("button",{name:"Switch"}).click();
      assert.equal(await scopeLabel(page),"Connections: Automatic → Flat");
      assert.deepEqual(await documentState(),["automatic","flat",baseline[2]+1,1]);
      await page.evaluate(() => WaffleNavHost.act("undo")); assert.deepEqual(await documentState(),baseline);
      await page.evaluate(() => WaffleNavHost.act("redo")); assert.equal(await notice.count(),0);
      await page.evaluate(ids => {
        const h = WaffleNavHost, top = h.docById(ids.top), child = h.docById(ids.child);
        const op = WaffleSchObjects.make("sheetsymbol",[10,0],{name:"Repeat(CH,3,4)",sheet:child.id,
          entries:[{id:"entry",name:"CLK",offset:2.54,side:"left",io:"input"}]});
        const cp = WaffleSchObjects.make("port",[12,0],{text:"CLK",io:"input"}); cp.id = "branch-port";
        h.edit(() => {top.items.push(op); child.items.push(cp);}, "Add sheet entry", [{doc:top,items:[op]}, {doc:child,items:[cp]}]);
      }, ids);
      await notice.getByRole("button",{name:"Keep Flat"}).click();
      assert.deepEqual(await documentState(),["flat","flat",baseline[2]+2,2]);
      await page.evaluate(() => WaffleNavHost.act("undo")); assert.equal(await scopeLabel(page),"Connections: Automatic → Flat");
      await page.evaluate(() => WaffleNavHost.act("redo"));
      assert.equal(await page.locator("#documents [aria-expanded]").count(),0);
      assert.equal(await page.locator('#documents [aria-level="1"]').count(),3);
      await page.locator('#document-tabs [data-kind="pcb"]').click();
      await openScope(page); await dialog.locator("input[name=project-net-scope][value=hierarchical]").check();
      await dialog.getByRole("button",{name:"Apply"}).click();
      assert.equal(await scopeLabel(page),"Connections: Hierarchical");
      const group = page.locator("#documents .doc-row").filter({has:page.locator(".doc-channels")});
      assert.equal(await group.locator(".doc-channels").textContent(),"×2");
      assert.equal(await group.getAttribute("aria-level"),"2"); assert.equal(await group.getAttribute("aria-expanded"),"false");
      await group.focus(); await page.keyboard.press("ArrowRight"); assert.equal(await group.getAttribute("aria-expanded"),"true");
      await page.keyboard.press("ArrowRight");
      const focus = page.locator("#documents :focus"); assert.equal(await focus.textContent(),"CH3");
      await page.keyboard.press("ArrowDown"); assert.equal(await focus.textContent(),"CH4"); assert.equal(await focus.getAttribute("aria-posinset"),"2");
      assert.equal(await page.locator("#documents .doc-row").count(),5, "the tree has the sheets and the board, and no ports");
      // A name opens: the row of a copy its channel, the repeated sheet's own row the sheet the copies share.
      const marked = page.locator('#documents [aria-current="true"]');
      const channel = () => page.evaluate(() => WaffleNavCommon.paletteInstance(WaffleNavHost, WaffleNavHost.currentId()) ?? null);
      const tabs = page.getByRole("tablist",{name:"Compiled sheet channels"}), chosen = tabs.locator('[aria-selected="true"]');
      await page.keyboard.press("Enter");
      await chosen.filter({hasText:"CH4"}).waitFor();
      assert.equal(await page.evaluate(() => WaffleNavHost.currentId()),ids.child); assert.equal(await marked.textContent(),"CH4");
      await group.click(); await chosen.filter({hasText:"Editor"}).waitFor();
      assert.equal(await marked.locator(".doc-channels").textContent(),"×2"); assert.equal(await channel(),null);
      assert.equal(await group.getAttribute("aria-expanded"),"true", "a click on the name does not fold the branch");
      // The arrow only folds, and what is folded stays folded until another sheet or copy comes on view.
      await group.locator("[data-tree-toggle]").click(); assert.equal(await group.getAttribute("aria-expanded"),"false");
      assert.equal(await page.evaluate(() => WaffleNavHost.currentId()),ids.child);
      await tabs.getByRole("tab",{name:"CH3",exact:true}).click();
      await marked.filter({hasText:"CH3"}).waitFor(); assert.equal(await group.getAttribute("aria-expanded"),"true");
      await group.locator("[data-tree-toggle]").click(); assert.equal(await marked.count(),0);
      await page.evaluate(() => WaffleNavHost.act("zoom-in")); assert.equal(await group.getAttribute("aria-expanded"),"false");
      const stayed = await page.evaluate(async ids => {
        const h = WaffleNavHost, L = WaffleLazy, channels = WaffleChannelTabs;
        let resume;
        await h.selectDocument(ids.board);
        document.querySelector("#documents .doc-row:has(.doc-channels) [data-tree-toggle]").click();
        globalThis.WaffleChannelTabs = undefined;
        globalThis.WaffleLazy = {...L, need:(name,opts) => name === "WaffleChannelTabs" ? new Promise(resolve => {resume = resolve;}) : L.need(name,opts)};
        try { [...document.querySelectorAll("#documents .doc-row")].find(r => r.textContent === "CH4").click(); }
        finally { globalThis.WaffleLazy = L; globalThis.WaffleChannelTabs = channels; }
        await h.selectDocument(ids.top);
        resume(channels);
        await new Promise(r => setTimeout(r));
        return [h.currentId() === ids.top, channels.activeInstance(h, ids.child)];
      }, ids);
      assert.equal(stayed[0], true, "a copy whose tabs load late cannot undo a later choice of sheet");
      assert.ok(!String(stayed[1]).endsWith("#1"), "and its tab is not chosen for a sheet that is no longer on view");
      // Applying the offered conversion is one checkpoint, including the selected scope.
      await openScope(page); await dialog.locator("input[name=project-net-scope][value=flat]").check();
      await dialog.getByRole("button",{name:"Apply"}).click();
      const initial = await documentState();
      const plan = () => page.evaluate(() => {
        const h = WaffleNavHost;
        window.conversionDecision = WaffleProjectConnections.convert(h,{from:"flat",to:"hierarchical",touched:[{doc:h.project().documents[0],items:[]}],
          apply() {h.project().documents[0].items.push(WaffleSchObjects.make("port",[2,0],{text:"TEST"}));}});
      });
      await plan(); assert.deepEqual(await documentState(),initial);
      await notice.getByRole("button",{name:"Cancel"}).click(); assert.equal(await page.evaluate(() => window.conversionDecision),false);
      assert.deepEqual(await documentState(),initial);
      await plan(); await notice.getByRole("button",{name:"Switch"}).click(); assert.equal(await page.evaluate(() => window.conversionDecision),true);
      assert.deepEqual(await documentState(),["hierarchical","hierarchical",initial[2]+1,initial[3]+1]);
      await page.evaluate(() => WaffleNavHost.act("undo")); assert.deepEqual(await documentState(),initial);
      await plan(); await page.evaluate(() => WaffleNavHost.edit(() => {WaffleNavHost.project().name += " amended";}));
      assert.equal(await page.evaluate(() => window.conversionDecision),false); assert.equal(await notice.count(),0);
    }
    // Up goes to the sheet symbol above the copy on view, and shows the copy that symbol is on, so Up again is right too.
    const ids = await page.evaluate(async () => {
      const p = Waffle.project("Up fixture"), [top] = p.documents, [other, mid, leaf] = ["Other", "Mid", "Leaf"].map(n => Waffle.sheet("schematic", n));
      const place = (on, name, sheet, y) => on.items.push(WaffleSchObjects.make("sheetsymbol", [10,y], {name, sheet:sheet.id, entries:[{id:Waffle.id(),name:"IN",side:"left",offset:5.08,io:"input"}]}));
      p.documents.push(other, mid, leaf);
      place(top,"O",other,0); place(top,"A",mid,40); place(top,"B",mid,80); place(other,"LO",leaf,0); place(mid,"LM",leaf,0);
      const port = WaffleSchObjects.make("port", [0,0], {text:"IN", io:"input"}); leaf.items.push(port);
      await WaffleNavHost.replaceProject(p,{force:true,copy:true,dirty:false});
      return {mid:mid.id, leaf:leaf.id, port:port.id};
    });
    const chosenSymbol = () => page.evaluate(() => {
      const h = WaffleNavHost, one = h.doc().items.find(i => h.selection().includes(i.id));
      return [h.doc().name, one?.name];
    });
    const viewLeafB = () => page.evaluate(async leaf => {
      const h = WaffleNavHost, copies = WaffleHierarchy.instancesCached(h.project()).instances;
      await h.selectDocument(leaf);
      await WaffleNavCommon.showInstance(h, leaf, copies.find(i => i.doc.id === leaf && i.parent.symbol?.name === "B").id);
    }, ids.leaf);
    await viewLeafB();
    await page.locator("#inspector").getByRole("button",{name:"Up to Mid · LM",exact:true}).click();
    await page.waitForFunction(mid => WaffleNavCommon.paletteInstance(WaffleNavHost, mid), ids.mid);
    assert.deepEqual(await chosenSymbol(),["Mid","LM"]);
    await page.evaluate(() => WaffleNavHost.act("sch-hierarchy-up"));
    assert.deepEqual(await chosenSymbol(),["Schematic","B"]);
    // Double-clicking a port on copy B also goes up to Mid · LM on copy B, not Other · LO.
    await viewLeafB();
    await page.evaluate(() => WaffleNavHost.act("fit-objects"));
    const portAt = await page.evaluate(portId => {
      const h = WaffleNavHost, port = h.doc().items.find(i => i.id === portId), r = h.canvas().getBoundingClientRect();
      const [x, y] = h.view().worldToScreen([port.x, port.y]);
      return [r.left + x, r.top + y];
    }, ids.port);
    await page.mouse.dblclick(portAt[0], portAt[1]);
    await page.waitForFunction(mid => WaffleNavHost.currentId() === mid && WaffleNavCommon.paletteInstance(WaffleNavHost, mid), ids.mid);
    assert.deepEqual(await chosenSymbol(),["Mid","LM"]);
    await page.evaluate(() => WaffleNavHost.act("sch-hierarchy-up"));
    assert.deepEqual(await chosenSymbol(),["Schematic","B"]);
    // Foreign Automatic is a source declaration. The native working copy fixes the
    // imported effective mode until a designer explicitly opts back into Automatic.
    const dir = path.join(__dirname, "../fixtures/altium/pidp11-io-expander");
    const source = ["PCB-PiDP11IOExpander.PrjPcb","PiDP11IOExpander.SchDoc","PiDP11IOExpander.PcbDoc"].map(name => path.join(dir,name));
    async function fresh(values) {
      const p = await browser.newPage();
      p.on("pageerror", e => errors.push(e.message));
      if (values) await p.addInitScript(values => localStorage.setItem("atrium.prefs",
        JSON.stringify({format:"atrium-prefs",version:1,values})), values);
      await p.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
      await p.getByRole("button", {name:"Continue to editor", exact:true}).click();
      return p;
    }
    // In the default profile (Links enabled), Properties › Links mounts a collapsed disclosure so the Links stack
    // stays unloaded at cold start until expanded or selected. (A visible sheet itself loads
    // WaffleDesignQueryRecord, through WaffleConnectionPreview and WaffleLiveSchematic.)
    const cold = await fresh();
    try {
      await cold.locator("#inspector .intel-links").waitFor();
      assert.deepEqual(await cold.evaluate(() => ({
        open: !!document.querySelector("#inspector .intel-links")?.open,
        linksUi: !!globalThis.WaffleLinksUI,
        linksDesktop: !!globalThis.WaffleLinksDesktop
      })), {open:false, linksUi:false, linksDesktop:false});
      const initial = await cold.evaluate(async () => {
        const h = WaffleNavHost, project = Waffle.project("First schematic edit");
        project.documents = [project.documents[0]];
        project.rules = {format:"atrium-rules",version:3,units:"mm",list:[
          {id:Waffle.id(),type:"ercNetScope",name:"Scoped override",enabled:true,priority:1,where:"schematic",
            scope:{languageVersion:1,source:'object where component.designator = "J1"'},netScope:"hierarchical"},
          {id:Waffle.id(),type:"ercNetScope",name:"Connections",enabled:true,priority:2,where:"schematic",
            scope:{languageVersion:1,source:"object"},netScope:"automatic"}
        ]};
        await h.replaceProject(project, {force:true,copy:true,dirty:false});
        const setting = WaffleHierarchy.scopeSetting(h.project());
        return {setting, effective:WaffleHierarchy.effectiveScope(h.project(), setting), dirty:h.isDirty(),
          history:h.undoSteps().history.length, compiled:!!globalThis.WaffleDesignQuery};
      });
      assert.deepEqual(initial, {setting:"automatic",effective:"global",dirty:false,history:0,compiled:false});
      await cold.waitForFunction(() => !!globalThis.WaffleProjectTree);
      await cold.evaluate(() => {
        const h = WaffleNavHost, sheet = h.doc();
        const port = WaffleSchObjects.make("port", [10,20], {text:"CLK",io:"input"});
        h.edit(() => sheet.items.push(port), "Place first port", [{doc:sheet,items:[port]}]);
      });
      await cold.locator("#project-scope-notice").getByRole("button", {name:"Switch"}).click();
      const scopeState = () => cold.evaluate(() => {
        const h = WaffleNavHost, project = h.project(), setting = WaffleHierarchy.scopeSetting(project);
        return [setting,WaffleHierarchy.effectiveScope(project, setting),h.undoSteps().history.length,h.doc().items.length];
      });
      assert.deepEqual(await scopeState(), ["automatic","flat",1,1]);
      await cold.evaluate(() => WaffleNavHost.act("undo"));
      assert.deepEqual(await scopeState(), ["automatic","global",0,0]);
    } finally {await cold.close();}
    // Enter on the stand-in's summary loads Links; focus moves to the real section's summary, so a
    // second Enter collapses it.
    const keyed = await fresh();
    try {
      // Properties rebuilds and the canvas takes focus as the start page closes; wait for that first.
      await keyed.waitForFunction(() => document.activeElement?.id === "canvas");
      const summary = keyed.locator("#inspector .intel-links > summary");
      await summary.waitFor();
      await keyed.evaluate(() => { window.linksStandIn = document.querySelector("#inspector .intel-links"); });
      await summary.focus();
      await keyed.keyboard.press("Enter");
      await keyed.waitForFunction(() => {
        const section = document.querySelector("#inspector .intel-links");
        return !!section && section !== window.linksStandIn && section.open && !section.querySelector("[aria-busy]");
      });
      assert.ok(await keyed.evaluate(() => document.activeElement === document.querySelector("#inspector .intel-links > summary")),
        "focus stays on the Links summary when the stand-in is replaced");
      await keyed.keyboard.press("Enter");
      assert.equal(await keyed.evaluate(() => document.querySelector("#inspector .intel-links").open), false);
    } finally {await keyed.close();}
    // Collapsing the stand-in before the Links stack arrives leaves it collapsed across inspector rebuilds
    // with WaffleLinksDesktop unloaded; a WaffleLinksDesktop load failure clears aria-busy, renders a
    // danger notice without an unhandled rejection (and without double-firing on queued toggle), and
    // allows retry on re-expand.
    const raced = await fresh();
    try {
      await raced.waitForFunction(() => document.activeElement?.id === "canvas");
      await raced.locator("#inspector .intel-links").waitFor();
      assert.deepEqual(await raced.evaluate(async () => {
        const standIn = document.querySelector("#inspector .intel-links"), cold = !globalThis.WaffleLinksUI;
        window.racedStandIn = standIn;
        // Its toggle listener starts the load; the collapse follows in the same task, before links-ui can load or
        // Properties can be rebuilt.
        standIn.open = true;
        standIn.dispatchEvent(new Event("toggle"));
        standIn.open = false;
        WaffleNavHost.inspect(); // a rebuild before the collapse's own toggle event
        await WaffleIntelUI.view("links");
        return {cold};
      }), {cold:true});
      await raced.waitForFunction(() => {
        const section = document.querySelector("#inspector .intel-links");
        return !!section && section !== window.racedStandIn;
      });
      assert.deepEqual(await raced.evaluate(() => {
        const section = document.querySelector("#inspector .intel-links");
        window.beforeTabSection = section;
        return {replaced:section !== window.racedStandIn, open:section.open, busy:!!section.querySelector("[aria-busy]"), desktop:!!globalThis.WaffleLinksDesktop};
      }), {replaced:true, open:false, busy:false, desktop:false});
      // Rebuilding the inspector with no selection (switching document tabs) keeps Links collapsed and unloaded.
      await raced.locator('#document-tabs [data-kind="pcb"]').click();
      await raced.waitForFunction(() => {
        const section = document.querySelector("#inspector .intel-links");
        return WaffleNavHost.doc()?.kind === "pcb" && !!section && section !== window.beforeTabSection;
      });
      assert.deepEqual(await raced.evaluate(() => {
        const section = document.querySelector("#inspector .intel-links");
        return {open:section.open, busy:!!section.querySelector("[aria-busy]"), desktop:!!globalThis.WaffleLinksDesktop};
      }), {open:false, busy:false, desktop:false});
      // Expanding Links in #inspector when WaffleLinksDesktop fails clears aria-busy, renders a danger notice,
      // and collapsing + re-expanding retries and succeeds. The load fails until the notice has been seen:
      // Properties can be rebuilt meanwhile, and the new section then loads again.
      await raced.evaluate(() => {
        const realLazy = globalThis.WaffleLazy;
        window.restoreLazy = () => { globalThis.WaffleLazy = realLazy; };
        globalThis.WaffleLazy = {...realLazy, need: name => name === "WaffleLinksDesktop" ?
          Promise.reject(Error("Links desktop unavailable")) : realLazy.need(name)};
      });
      const summary = raced.locator("#inspector .intel-links > summary");
      await summary.click();
      await raced.locator('#inspector .intel-links .ui-notice[data-tone="danger"]', {hasText:"Links desktop unavailable"}).waitFor();
      assert.deepEqual(await raced.evaluate(() => {
        const section = document.querySelector("#inspector .intel-links");
        return {open:section.open, busy:!!section.querySelector("[aria-busy]"), desktop:!!globalThis.WaffleLinksDesktop};
      }), {open:true, busy:false, desktop:false});
      await summary.click();
      await raced.waitForFunction(() => !document.querySelector("#inspector .intel-links")?.open);
      await raced.evaluate(() => window.restoreLazy());
      await summary.click();
      await raced.waitForFunction(() => {
        const section = document.querySelector("#inspector .intel-links");
        return !!globalThis.WaffleLinksDesktop && !!section?.open && !section.querySelector("[aria-busy]") && !section.querySelector(".ui-notice");
      });
      assert.ok(await raced.locator("#inspector .intel-links .ui-empty, #inspector .intel-links .ui-section").count() > 0);
      // A section fades out after a real click. Properties rebuilt meanwhile keeps it closed: Links, and a section of
      // the inspector's own.
      for (const kind of [".intel-links", "[data-disclosure-key]"]) {
        const section = raced.locator("#inspector details" + kind).first();
        if (!await section.evaluate(n => n.open)) await section.locator(":scope > summary").click();
        await raced.waitForFunction(kind => document.querySelector("#inspector details" + kind + "[open]:not(.ui-detail-closing)"), kind);
        // At the start of the fade, not after a delay: a busy machine could be past the fade by then.
        await section.evaluate(n => new MutationObserver((_, seen) => {
          if (!n.classList.contains("ui-detail-closing")) return;
          seen.disconnect();
          window.closedSection = {node:n, fading:n.open};
          WaffleNavHost.inspect();
        }).observe(n, {attributes:true, attributeFilter:["class"]}));
        await section.locator(":scope > summary").click();
        await raced.waitForFunction(kind => {
          const now = document.querySelector("#inspector details" + kind);
          return !!window.closedSection && !!now && now !== window.closedSection.node;
        }, kind);
        assert.deepEqual(await raced.evaluate(kind => {
          const {fading} = window.closedSection;
          delete window.closedSection;
          return {fading, open:document.querySelector("#inspector details" + kind).open};
        }, kind), {fading:true, open:false}, kind + " closed with a click stays closed when Properties is rebuilt during the fade");
      }
    } finally {await raced.close();}
    // Loading WaffleLinksUI via assist.open-link on cold start must not auto-expand Links on the next
    // unselected inspector rebuild, and submitting an empty URL in Open Waffle Link must load
    // WaffleLinksDesktop cleanly and report an invalid-link notice without crashing.
    const openLinkCold = await fresh();
    try {
      await openLinkCold.waitForFunction(() => document.activeElement?.id === "canvas");
      await openLinkCold.locator("#inspector .intel-links").waitFor();
      await openLinkCold.evaluate(() => {
        window.coldStandIn = document.querySelector("#inspector .intel-links");
        WaffleKeymap.command("assist.open-link").run();
      });
      const openDialog = openLinkCold.locator("dialog[open]");
      await openDialog.getByLabel("Waffle link").waitFor();
      await openLinkCold.keyboard.press("Escape");
      await openDialog.waitFor({state:"detached"});
      assert.deepEqual(await openLinkCold.evaluate(() => ({
        linksUi:!!globalThis.WaffleLinksUI,
        linksDesktop:!!globalThis.WaffleLinksDesktop
      })), {linksUi:true, linksDesktop:false});
      // Initial-open inspect() whose WaffleLinksDesktop load rejects immediately must not double-fire on queued toggle.
      assert.deepEqual(await openLinkCold.evaluate(async () => {
        const realLazy = globalThis.WaffleLazy, host = document.createElement("div");
        document.body.append(host);
        let desktopLoads = 0;
        globalThis.WaffleLazy = {...realLazy, need(name) {
          if (name === "WaffleLinksDesktop") {
            desktopLoads++;
            return Promise.reject(Error("Links desktop unavailable"));
          }
          return realLazy.need(name);
        }};
        try {
          await WaffleLinksUI.inspect(host, {open:true});
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
          const section = host.querySelector(".intel-links");
          return {
            desktopLoads,
            open:section.open,
            busy:!!section.querySelector("[aria-busy]"),
            notice:section.querySelector('.ui-notice[data-tone="danger"]')?.textContent || "",
            desktop:!!globalThis.WaffleLinksDesktop
          };
        } finally {
          host.remove();
          globalThis.WaffleLazy = realLazy;
        }
      }), {desktopLoads:1, open:true, busy:false, notice:"Links desktop unavailable", desktop:false});
      // Unselected tab switch rebuilds inspector while WaffleLinksUI is loaded: Links stays collapsed & desktop unloaded.
      await openLinkCold.locator('#document-tabs [data-kind="pcb"]').click();
      await openLinkCold.waitForFunction(() => {
        const section = document.querySelector("#inspector .intel-links");
        return WaffleNavHost.doc()?.kind === "pcb" && !!section && section !== window.coldStandIn;
      });
      assert.deepEqual(await openLinkCold.evaluate(() => {
        const section = document.querySelector("#inspector .intel-links");
        return {open:section.open, busy:!!section.querySelector("[aria-busy]"), desktop:!!globalThis.WaffleLinksDesktop};
      }), {open:false, busy:false, desktop:false});
      // Submitting empty/whitespace URL while WaffleLinksDesktop is still cold loads it and shows invalid-link notice.
      await openLinkCold.evaluate(() => WaffleKeymap.command("assist.open-link").run());
      await openDialog.getByLabel("Waffle link").fill("   ");
      await openDialog.getByRole("button", {name:"Open"}).click();
      await openDialog.locator('.ui-notice[data-tone="danger"]', {hasText:"not a Waffle link"}).waitFor();
      assert.equal(await openLinkCold.evaluate(() => !!globalThis.WaffleLinksDesktop), true);
      await openLinkCold.keyboard.press("Escape");
      await openDialog.waitFor({state:"detached"});
      // Selecting an object after assist.open-link + unselected tab switch still auto-expands Links.
      await openLinkCold.evaluate(() => {
        const h = WaffleNavHost, doc = h.doc();
        const via = {id:Waffle.id(), kind:"via", x:10, y:10, diameter:0.6, drill:0.3, layer:"Multi", net:""};
        h.edit(() => doc.items.push(via), "Add via for links expand check", [{doc, items:[via]}]);
        h.select([via.id], via.id);
      });
      await openLinkCold.waitForFunction(() => {
        const section = document.querySelector("#inspector .intel-links");
        return !!section?.open && !section.querySelector("[aria-busy]") && !!section.querySelector(".ui-empty, .ui-section");
      });
    } finally {await openLinkCold.close();}
    const imported = await fresh();
    let workingCopy, sheetId;
    try {
      await imported.locator("#file-input").setInputFiles(source);
      await imported.waitForFunction(()=>WaffleNavHost.importSession()?.state==="unsaved");
      sheetId = await imported.evaluate(async () => {
        const h = WaffleNavHost;
        const project = h.project(), sheet = project.documents.find(d => d.kind === "schematic"), H = WaffleHierarchy;
        const invariant = () => H.sourceAutomatic(project) && H.scopeSetting(project) === "global" && !document.getElementById("project-scope-notice");
        if (!invariant() || H.effectiveScope(project, "automatic") !== "global") throw Error("Initial source scope lost");
        const x = await WaffleLazy.need("WaffleAltiumExport");
        if (!x.exportProject(project).files[0].content.includes("HierarchyMode=0")) throw Error("Untouched source Automatic lost on export");
        h.selectDocument(sheet.id);
        h.edit(() => sheet.items.push(WaffleSchObjects.make("port",[0,0],{text:"ADDED"})), "Place first port");
        if (!invariant() || H.effectiveScope(project, "automatic") !== "flat") throw Error("First port reinterpreted the imported design");
        const out = x.exportProject(project);
        if (!out.files[0].content.includes("HierarchyMode=3") || !out.diagnostics.some(d => /scope exported/.test(d))) throw Error("Edited source exported with changed connectivity");
        return sheet.id;
      });
      workingCopy = await saveFirstProjectZIP(imported);
      assert.equal((await readProjectZIP(workingCopy.buffer)).manifest.header.entryDocument,sheetId);
    } finally {await imported.close();}
    const restored = await fresh();
    try {
      await openProjectZIP(restored,workingCopy);
      await restored.waitForFunction(id=>WaffleNavHost.currentId()===id && WaffleNavHost.folderProject()?.hasPresented(id),sheetId);
      await restored.evaluate(async () => {
        const h = WaffleNavHost, H = WaffleHierarchy;
        const project = h.project(), sheet = h.doc();
        if (!H.sourceAutomatic(project) || H.scopeSetting(project) !== "global") throw Error("Reopening lost the source scope");
        const child = Waffle.sheet("schematic", "Added child");
        const symbol = WaffleSchObjects.make("sheetsymbol", [18,0], {sheet:child.id, name:"Child",
          entries:[{id:"source-entry",name:"ADDED",side:"left",offset:2.54,io:"unspecified"}]});
        h.edit(() => {project.documents.push(child); sheet.items.push(symbol);}, "Add first sheet entry");
        if (document.getElementById("project-scope-notice") || H.compileCached(project).effective !== "global") throw Error("First entry reinterpreted the reopened design");
      });
      const settings = await openScope(restored);
      await settings.locator("input[name=project-net-scope][value=automatic]").check(); await settings.getByRole("button",{name:"Apply"}).click();
      await restored.evaluate(() => {
        const h = WaffleNavHost, p = h.project(), s = p.documents.find(d => d.kind === "schematic").items.find(i => i.entries?.some(e => e.id === "source-entry"));
        if (WaffleHierarchy.sourceAutomatic(p)) throw Error("Explicit Automatic did not override source mode");
        h.edit(() => {s.entries = [];}, "Remove last sheet entry");
      });
      await restored.locator("#project-scope-notice").getByRole("button",{name:"Keep Hierarchical"}).waitFor();
    } finally {await restored.close();}
    assert.deepEqual(errors,[]);
    console.log("PASS real Projects controls in light/dark and PCB/schematic, repeated channels, the sheet or copy on view followed and chosen in the tree, Switch/Keep/Undo and deferred frame conversion");
  } finally {await page.close();}
};
if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  (async () => {const browser = await chromium.launch({channel:"chrome"});
    try {await module.exports(browser);} finally {await browser.close();}})().catch(e => {console.error(e); process.exitCode = 1;});
}
