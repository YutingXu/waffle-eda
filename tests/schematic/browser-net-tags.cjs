"use strict";
// Net tags in the editor (Waffle.isNetTag, Waffle.itemNet): a power port, port or off-sheet connector names its
// net wherever a net label does. The context menu gives each the net menu under its own heading, the Signals
// panel makes a signal from a selected off-sheet connector, the query helper offers their nets, a problem card names an off-sheet connector, an
// object card keeps clear of a power port on the hovered wire's net, and Space turns a selected text or net
// label (Altium: Space rotates the selected object) while it still pans with nothing turnable selected. On a sheet
// placed twice, every view names the channel on view, however it was chosen.
// node tests/schematic/browser-net-tags.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

// The channel each view of a sheet placed twice shows (the fixture "Channels" below, part-r selected, Properties, List and Nets on view).
// canvas: the channel the calculation block was last drawn for, and what it said.
const channelViews = page => page.evaluate(() => {
  const host = WaffleNavHost, bar = document.getElementById("channel-tab-bar"), doc = host.doc();
  host.flushChrome(); // Properties follows a selection in the next frame: nothing may be owed when it is read, or filled next.
  const label = id => WaffleHierarchy.instancesCached(host.project()).instances.find(i => i.id === id)?.suffix ?? id ?? null;
  return {
    tab:bar.querySelector("[role=tab][aria-selected=true]").textContent, compiled:bar.querySelector(".channel-tab-meta").textContent,
    palette:label(WaffleNavCommon.paletteInstance(host, doc.id)), calculation:label(WaffleCalculationActions.activeInstance(host, doc)),
    canvas:label(drawnCalculation.instance) + ": " + drawnCalculation.text,
    properties:document.querySelector('#inspector [aria-label="Channel designator override"]')?.placeholder ?? null,
    list:[...document.querySelectorAll(".pl-panel td")].find(td => /^SIG/.test(td.textContent))?.textContent,
    nets:WaffleNetsPanel.rows().find(r => /^SIG/.test(r.name))?.name
  };
});
async function showsChannel(page, channel, step, tab = channel) {
  const suffix = channel && "_" + channel, net = "SIG" + (suffix || "");
  const expected = {tab:tab || "Editor", compiled:tab ? "Compiled · " + tab : "2 compiled channels", palette:suffix, calculation:suffix,
    canvas:suffix + ": " + (channel ? "6" : "Choose a sheet instance."), properties:suffix && "R1" + suffix, list:net};
  if (channel) expected.nets = net;
  let views;
  for (const until = Date.now() + 2000; Date.now() < until; await page.waitForTimeout(50)) {
    views = await channelViews(page);
    if (!channel) delete views.nets;
    if (JSON.stringify(views) === JSON.stringify(expected)) break;
  }
  assert.deepEqual(views, expected, step + ": every view names " + (channel || "the source sheet"));
}

async function netTags(browser) {
  const page = await browser.newPage({viewport:{width:1280,height:880}}), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(10000);
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.evaluate(async () => {
      const host = WaffleNavHost, S = WaffleSchObjects, project = Waffle.project("Net tags", []), [sheet] = project.documents;
      const tag = (kind, at, o) => ({...S.make(kind, at, o), id:kind + "-" + o.text});
      sheet.items.push({id:"wire-gnd", kind:"wire", points:[[0, 0], [60, 0]]}, tag("power", [0, 0], {text:"GND"}),
        tag("offsheet", [0, 30], {text:"CLK"}), tag("port", [30, 30], {text:"DATA"}),
        {id:"netlabel-A", kind:"netlabel", x:60, y:30, text:"A"}, {id:"text-T", kind:"label", x:60, y:50, text:"T"});
      await host.replaceProject(project, {copy:true, force:true});
      await host.prepareLaunch();
      host.selectDocument(host.project().documents.find(d => d.kind === "schematic").id);
      WaffleKeymap.setPreset("altium");
      await WaffleLazy.need(["WaffleContextMenu", "WaffleCrossProbe", "WaffleSignalsPanelUI", "WaffleChecks", "WaffleSchPlace"]);
      host.zoomTo([-10, -20, 80, 60]);
    });
    const screen = world => page.evaluate(world => {
      const host = WaffleNavHost, r = host.canvas().getBoundingClientRect(), [x, y] = host.view().worldToScreen(world);
      return [r.left + x, r.top + y];
    }, world);

    // Context menu: every net tag gets the net menu, headed by its own kind and net.
    for (const [id, heading] of [["offsheet-CLK", "Off sheet connector · CLK"], ["power-GND", "Power port · GND"], ["port-DATA", "Port · DATA"]]) {
      const menu = await page.evaluate(id => {
        const H = WaffleNavHost, d = H.doc(), item = d.items.find(i => i.id === id);
        WaffleContextMenu.open(H, 300, 300, {hit:{item, doc:d, point:[item.x, item.y]}});
        const m = [...document.querySelectorAll(".nav-menu[role=menu]")].at(-1);
        const out = {head:m.querySelector(".nav-menu-head")?.textContent, net:!!m.querySelector('[data-menu-action="select-net"]')};
        WaffleContextMenu.close(false);
        return out;
      }, id);
      assert.deepEqual(menu, {head:heading, net:true}, id + " opens the net menu under its own heading");
    }
    // On a selection of several the commands act on all of it, so the head counts them: one kind by its name.
    assert.deepEqual(await page.evaluate(() => {
      const H = WaffleNavHost, d = H.doc(), item = d.items.find(i => i.id === "offsheet-CLK"), twin = {...item, id:"offsheet-TWIN"};
      H.edit(() => d.items.push(twin));
      const heads = [[item.id, twin.id], [item.id, "power-GND"]].map(ids => {
        H.select(ids, item.id);
        WaffleContextMenu.open(H, 300, 300, {hit:{item, doc:d, point:[item.x, item.y]}});
        const head = [...document.querySelectorAll(".nav-menu-head")].at(-1).textContent;
        WaffleContextMenu.close(false);
        return head;
      });
      H.act("undo"); H.select([]);
      return heads;
    }), ["2 off sheet connectors", "2 objects"]);

    // Signals panel: New makes a signal from the selected off-sheet connector's net.
    await page.evaluate(() => { WaffleNavHost.select(["offsheet-CLK"], "offsheet-CLK"); WaffleSignalsPanelUI.toggle(WaffleNavHost, true); });
    await page.locator(".sig-btn", {hasText:/^New$/}).first().click();
    assert.deepEqual(await page.evaluate(() => WaffleNavHost.project().signals?.signals?.map(s => [s.name, s.legs[0].nets]) ?? null), [["CLK", ["CLK"]]],
      "a selected off-sheet connector gives the Signals panel its net");
    await page.evaluate(() => { WaffleSignalsPanelUI.toggle(WaffleNavHost, false); WaffleNavHost.select([]); });

    // Query helper: InNet offers every net the sheet has, named by power ports, ports and off-sheet connectors too.
    await page.evaluate(() => WaffleNavHost.act("query-panel"));
    const helper = page.locator('select[aria-label="Query helper value"]');
    await helper.waitFor({state:"attached"});
    assert.deepEqual(await helper.evaluate(s => [...s.options].map(o => o.value)), ["A", "CLK", "DATA", "GND"], "the query helper offers each net tag's net");
    await page.evaluate(() => WaffleNavHost.act("query-panel"));

    // Problem card: an unconnected off-sheet connector's marker names it.
    const names = await page.evaluate(async () => {
      const h = WaffleNavHost, d = h.doc();
      await WaffleChecks.checkDesign(h, {});
      const pane = h.panes().find(p => p.active), r = pane.canvas.getBoundingClientRect();
      for (const v of WaffleSchMarkers.list(d.id)) {
        if (!v.objects.some(o => o.id === "offsheet-CLK")) continue;
        const [x, y] = pane.view.worldToScreen(v.at[0].point), hit = WaffleProblemHover._find(pane, r.left + x, r.top + y);
        if (hit) return hit.entries.flatMap(e => e.objects);
      }
      return null;
    });
    assert.ok(names?.includes("CLK"), "the problem card names the off-sheet connector: " + JSON.stringify(names));

    // Object card: hovering the GND wire, the card keeps off a power port on GND where it would land.
    const hoverCard = async () => {
      await page.mouse.move(...await screen([40, 30]));
      await page.locator("#waffle-tooltip.is-card").waitFor({state:"hidden"}).catch(() => {});
      await page.mouse.move(...await screen([30, 0]), {steps:3});
      await page.locator("#waffle-tooltip.is-card").waitFor({state:"visible"});
      const card = await page.evaluate(() => { const b = document.getElementById("waffle-tooltip").getBoundingClientRect(); return [b.left, b.top, b.right, b.bottom]; });
      await page.mouse.move(...await screen([40, 30]));
      return card;
    };
    const first = await hoverCard(), [cx, cy] = [(first[0] + first[2]) / 2, (first[1] + first[3]) / 2];
    const port = await page.evaluate(([cx, cy]) => {
      const h = WaffleNavHost, d = h.doc(), r = h.canvas().getBoundingClientRect(), [x, y] = h.view().screenToWorld([cx - r.left, cy - r.top]);
      const item = {...WaffleSchObjects.make("power", [Math.round(x), Math.round(y)], {text:"GND"}), id:"power-under-card"};
      h.edit(() => d.items.push(item));
      const b = WaffleNavCommon.itemBox(d, h.defs(), item), s = [[b[0], b[1]], [b[2], b[3]]].map(q => h.view().worldToScreen(q).map((v, i) => v + (i ? r.top : r.left)));
      return [Math.min(s[0][0], s[1][0]), Math.min(s[0][1], s[1][1]), Math.max(s[0][0], s[1][0]), Math.max(s[0][1], s[1][1])];
    }, [cx, cy]);
    assert.ok(port[0] < first[2] && port[2] > first[0] && port[1] < first[3] && port[3] > first[1], "the power port sits where the card first opened");
    const second = await hoverCard();
    assert.ok(!(port[0] < second[2] && port[2] > second[0] && port[1] < second[3] && port[3] > second[1]),
      "the card moves off the power port on the hovered net: " + JSON.stringify({port, second}));

    // Space: turns a selected net label or text; with nothing turnable selected it pans while held.
    for (const id of ["netlabel-A", "text-T"]) {
      await page.evaluate(id => WaffleNavHost.select([id], id), id);
      await page.locator("#canvas").focus();
      await page.keyboard.press("Space");
      const angle = await page.evaluate(id => WaffleNavHost.doc().items.find(i => i.id === id).angle, id);
      assert.ok(angle === 90 || angle === 270, id + " turns a quarter with Space: " + angle);
    }
    await page.evaluate(() => WaffleNavHost.select([]));
    await page.keyboard.down("Space");
    assert.equal(await page.evaluate(() => WaffleNavHost.allowsHover(WaffleNavHost.canvas())), false, "Space with nothing selected holds the pan");
    await page.keyboard.up("Space");

    // A sheet placed twice: a tab, a return to the sheet, a jump, Back, a workspace window's refresh, another open
    // project and an edit that ends a channel each leave every view on one channel.
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleCalculationSheet");
      const {draw} = WaffleCalculationDisplay;
      globalThis.WaffleCalculationDisplay = {...WaffleCalculationDisplay, draw(ctx, item, evaluated, o) {
        globalThis.drawnCalculation = {instance:WaffleCalculationActions.activeInstance(WaffleNavHost, WaffleNavHost.doc()),
          text:evaluated?.result?.display ?? evaluated?.result?.diagnostic?.message ?? null};
        return draw(ctx, item, evaluated, o);
      }};
      const host = WaffleNavHost, S = WaffleSchObjects, def = Waffle.clone(WaffleParts.catalogue.find(d => d.prefix === "R"));
      const project = Waffle.project("Channels", [def]), [top] = project.documents;
      const sheet = {...Waffle.sheet("schematic", "Channel"), id:"channel"};
      sheet.items.push({id:"wire-sig", kind:"wire", points:[[0, 0], [60, 0]]}, {id:"label-sig", kind:"netlabel", x:0, y:0, text:"SIG"},
        {...Waffle.instantiate(project, def, [30, 40]), id:"part-r", ref:"R1"},
        WaffleCalculationRecords.backing({id:"calculation", x:0, y:8, source:"2*3"}));
      project.documents.splice(1, 0, sheet);
      top.items.push({...S.make("sheetsymbol", [100, 0], {name:"Repeat(CH,1,2)", sheet:"channel"}), id:"symbol"});
      await host.replaceProject(project, {copy:true, force:true});
      await WaffleLazy.need(["WaffleChannelTabs", "WaffleMultichannel", "WaffleConnectionPreview", "WaffleCalculationActions", "WafflePCBList"]);
      host.selectDocument("channel"); host.select(["part-r"], "part-r");
      WafflePCBList.open({scope:"all"}); host.act("nets-panel");
      WaffleDock.moveTo("pcb-list", {area:"bottom", mode:"end"}); WaffleDock.moveTo("nets", {area:"left", mode:"end"}); WaffleDock.reveal("properties");
      host.zoomTo([-10, -20, 80, 60]);
    });
    const tab = name => page.locator("#channel-tab-bar [role=tab]", {hasText:name}).click();
    const activate = channel => page.evaluate(channel => WaffleConnectionPreview.activateInstance("channel",
      WaffleChannelTabs.instancesForDoc(WaffleNavHost.project(), WaffleNavHost.doc()).find(i => i.suffix === "_" + channel).id), channel);
    const repeat = name => page.evaluate(name => {
      const host = WaffleNavHost, top = host.project().documents[0], symbol = top.items.find(i => i.id === "symbol");
      host.edit(() => { symbol.name = name; }, "Change channels", [{doc:top, items:[symbol]}]);
    }, name);
    const ends = async () => {
      await repeat("Repeat(CH,1,1)");
      await page.waitForFunction(() => document.getElementById("channel-tab-bar").hidden && drawnCalculation.text === "6");
      await repeat("Repeat(CH,1,2)"); await showsChannel(page, null, "the channel on view ended");
    };
    const jump = id => page.evaluate(id => WaffleCamera.jump(id ?? WaffleNavHost.project().documents[0].id,
      () => { if (id) WaffleNavHost.select(["part-r"], "part-r"); }), id);
    const back = () => page.evaluate(() => WaffleNavHost.act("view-back"));
    await showsChannel(page, null, "the sheet opened");
    for (const channel of ["CH1", "CH2"]) { await tab(channel); await showsChannel(page, channel, "the " + channel + " tab"); }
    await page.evaluate(() => {
      const host = WaffleNavHost;
      host.selectDocument(host.project().documents[0].id); host.selectDocument("channel"); host.select(["part-r"], "part-r");
    });
    await showsChannel(page, "CH2", "leaving the sheet and returning");
    await page.evaluate(() => WaffleNavHost.act("sheet-overview"));
    await page.locator("#doc-view-sheet-overview .sheet-overview-node", {hasText:"Channel"}).click();
    await page.evaluate(() => WaffleNavHost.select(["part-r"], "part-r"));
    await showsChannel(page, "CH2", "Sheet Overview");
    const override = page.locator('#inspector [aria-label="Channel designator override"]');
    await override.fill("R7"); await override.press("Enter");
    assert.deepEqual(await page.evaluate(() => {
      const host = WaffleNavHost, part = host.doc().items.find(i => i.id === "part-r");
      return WaffleChannelTabs.instancesForDoc(host.project(), host.doc()).map(i => WaffleMultichannel.overrideOf(host.project(), i, part) || "");
    }), ["", "R7"], "Channel ref is written to the channel on view");
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await page.evaluate(() => WaffleNavHost.select(["part-r"], "part-r"));
    for (const before of ["CH1", "CH2"]) {
      await tab(before); await activate(before === "CH1" ? "CH2" : "CH1"); await tab("CH2");
      await showsChannel(page, "CH2", "the CH2 tab after the " + before + " tab and a jump to the other channel");
    }
    await tab("CH1"); await jump(); await jump("channel"); await tab("CH2"); await jump();
    for (const step of ["first", "second", "third"]) {
      await back();
      if (step !== "second") await showsChannel(page, "CH2", "Back to the sheet, the " + step + " step");
    }
    const refresh = () => page.evaluate(async () => {
      const host = WaffleNavHost;
      await host.replaceProject(structuredClone(host.project()), {force:true, dirty:false, workspaceMirror:true, document:"channel"});
      host.select(["part-r"], "part-r");
    });
    await refresh(); await showsChannel(page, "CH2", "a workspace window's refresh");
    await page.evaluate(async () => {
      const host = WaffleNavHost, first = host.activeProjectId();
      if (!await host.openProject(Waffle.project("Other", []), {forceNewSlot:true, dirty:false})) throw Error("open refused");
      if (!await host.activateProject(first)) throw Error("switch refused");
      host.select(["part-r"], "part-r");
    });
    await showsChannel(page, "CH2", "another open project and back");
    await ends();
    await activate("CH2"); await ends();
    for (const channel of ["CH2", "CH1"]) { await activate(channel); await showsChannel(page, channel, "a jump to " + channel + " with no tab chosen", null); }
    await jump(); await back(); await showsChannel(page, "CH1", "Back to a jump with no tab chosen", null);
    await refresh(); await showsChannel(page, "CH1", "a workspace window's refresh after a jump with no tab chosen", null);
    await page.evaluate(() => { WaffleNavHost.act("nets-panel"); WafflePCBList.toggle(false); });
    await tab("CH2");

    // Instance 2 on view: the Signals panel and the object card read instance 2's net
    // (WaffleHierarchy.sheetNets with WaffleNavCommon.paletteInstance), not instance 1's.
    await page.evaluate(() => { WaffleNavHost.select(["label-sig"], "label-sig"); WaffleSignalsPanelUI.toggle(WaffleNavHost, true); });
    await page.locator(".sig-btn", {hasText:/^New$/}).first().click();
    assert.deepEqual(await page.evaluate(() => WaffleNavHost.project().signals?.signals?.map(s => s.legs[0].nets) ?? null), [["SIG_CH2"]],
      "the Signals panel takes the net of the instance on view");
    await page.evaluate(() => { WaffleSignalsPanelUI.toggle(WaffleNavHost, false); WaffleNavHost.select([]); });
    await page.mouse.move(...await screen([40, 30]));
    await page.mouse.move(...await screen([30, 0]), {steps:3});
    await page.locator("#waffle-tooltip.is-card").waitFor({state:"visible"});
    const card = await page.locator("#waffle-tooltip").textContent();
    assert.ok(card.includes("SIG_CH2") && !card.includes("SIG_CH1"), "the object card names the net of the instance on view: " + card);
    assert.deepEqual(errors, []);
    console.log("PASS net tags: net menu and heading, Signals panel, query helper nets, problem card name, object card clearance, Space rotates text and net labels and pans otherwise, one channel in every view of a repeated sheet, instance 2 nets in the Signals panel and object card");
  } finally {await page.close();}
}

if (require.main === module)
  require("../support/standalone-chromium.cjs")({channel:"chrome"}, netTags, error => {console.error(error); process.exitCode = 1;});
module.exports = netTags;
