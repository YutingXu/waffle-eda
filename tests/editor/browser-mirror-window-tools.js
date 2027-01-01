"use strict";
// The tool in hand in a secondary workspace window (#381). Such a window shows its owner's project: each edit
// made in it goes to the owner and comes back as a refresh, a same-project replace
// (replaceProject(..., {workspaceMirror: true}), as project-window-client.js does), and so does every edit made
// in another window. A refresh keeps a tool whose state is positions, ids and options (editor.js followTools),
// the channel cards (channels.js) and the panels that show the project (the table editor, the sheet widget editor,
// whose Upgrade to full table opens the table editor when the owner's upgrade arrives, the Testpoint Manager,
// the command palette, the netlist view, and the sheet instance and entry the connection preview keeps); another
// project ends them: a workspace tab switch to a second open project whose sheet has the same id (the reset is
// handed {switched: true}) and a replace by another project (no detail).
// Run: node tests/editor/browser-mirror-window-tools.js (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

// This window becomes a mirror: an edit goes to window.__main (the owner's copy) and returns one task later, or
// window.__latency ms later (the owner's round trip, which ends after the edit's caller has moved on).
const becomeMirror = page => page.evaluate(() => {
  const H = WaffleNavHost, copy = p => JSON.parse(JSON.stringify(p));
  window.__main = copy(H.project());
  window.__refreshes = 0;
  window.__refresh = async () => {
    await H.replaceProject(copy(window.__main), {force: true, dirty: false, workspaceMirror: true, document: H.currentId()});
    window.__refreshes++;
  };
  globalThis.WaffleProjectWindowClient = {
    isMirror: () => true, copyProject: copy,
    submit(before, after) {
      window.__main = copy(after);
      return new Promise(resolve => setTimeout(resolve, window.__latency || 0)).then(window.__refresh).then(() => ({held: true, alone: true}));
    },
    forward: () => Promise.resolve(true), visibleTabs: t => t, probeHere: () => false, routeProbe: () => false,
  };
});
// An edit made in another window: the owner's copy changes, and this window is refreshed.
const otherWindowEdit = page => page.evaluate(async () => {
  const sheet = window.__main.documents.find(d => d.kind === "schematic");
  sheet.items.push({id: "other-window-label", kind: "netlabel", x: -500, y: -500, text: "ELSEWHERE"});
  await window.__refresh();
});
// (Only a main window changes project, with the same tools: a detached one refuses, leave-project.js.)
const asMain = (page, change, arg) => page.evaluate(async ([change, arg]) => {
  const client = WaffleProjectWindowClient, mirror = client.isMirror;
  client.isMirror = () => false;
  try { if (!await (0, eval)("(" + change + ")")(arg)) throw Error("The change of project was refused."); } finally { client.isMirror = mirror; }
}, [String(change), arg]);
const otherProject = page => asMain(page, () => {
  const h = WaffleNavHost;
  return h.replaceProject({...JSON.parse(JSON.stringify(h.project())), id: "other-project"}, {force: true, dirty: false, document: h.currentId()});
});
// The second open project (setup): a copy of the first under another id, showing the same sheet.
const switchTab = (page, i) => asMain(page, i => WaffleNavHost.activateProject(window.__projects[i]), i);
// (A dismissed card is removed when its closing motion ends.)
const ended = async page => {
  await page.waitForFunction(() => !document.querySelector(".sch-channels-card"), null, {timeout: 2000}).catch(() => {});
  return page.evaluate(() => [WaffleNavHost.tool(), !!globalThis.WaffleSchChannels?.active(), document.querySelectorAll(".sch-channels-card").length]);
};
// arm(page) puts the tool in hand again before each.
async function anotherProjectEnds(page, arm, what) {
  await arm(page);
  const sheet = await page.evaluate(() => WaffleNavHost.currentId());
  await switchTab(page, 1);
  assert.equal(await page.evaluate(() => WaffleNavHost.currentId()), sheet, "the second project shows the same sheet id");
  assert.deepEqual(await ended(page), ["select", false, 0], "a tab switch to another project ends " + what);
  await switchTab(page, 0);
  await arm(page);
  await otherProject(page);
  assert.deepEqual(await ended(page), ["select", false, 0], "a replace by another project ends " + what);
}
const at = (page, fx, fy) => page.evaluate(([fx, fy]) => {
  const r = WaffleNavHost.canvas().getBoundingClientRect(); return [r.left + r.width * fx, r.top + r.height * fy];
}, [fx, fy]);
const refreshed = (page, n) => page.waitForFunction(n => window.__refreshes >= n, n);
const count = (page, kind) => page.evaluate(k => WaffleNavHost.doc().items.filter(i => i.kind === k).length, kind);
const state = page => page.evaluate(() => WaffleNavHost.tool());
const placeResistor = page => page.evaluate(() => {
  const h = WaffleNavHost, defs = [...h.defs().values()];
  h.placeDef(defs.find(d => /^R/i.test(d.prefix || d.name || "") && d.symbol) || defs.find(d => d.symbol), "schematic");
});

const armPlacement = async page => {
  await placeResistor(page);
  await page.waitForFunction(() => WaffleNavHost.tool() === "place");
};

async function placement(page) {
  await armPlacement(page);
  const parts = await count(page, "part");
  await page.mouse.click(...await at(page, .5, .9));
  await refreshed(page, 1);
  assert.equal(await state(page), "place", "the refresh of a placed part keeps the placement");
  // Another window gives the component a new value: the next part placed is the refreshed project's.
  const def = await page.evaluate(() => {
    const h = WaffleNavHost, placed = h.doc().items.filter(i => i.kind === "part").at(-1);
    window.__main.library.find(d => d.id === placed.def).value = "REFRESHED";
    return placed.def;
  });
  await otherWindowEdit(page);
  assert.equal(await state(page), "place", "another window's edit keeps the placement");
  await page.mouse.click(...await at(page, .6, .9));
  await refreshed(page, 3);
  assert.deepEqual([await state(page), await count(page, "part")], ["place", parts + 2], "the next click places the next part");
  assert.equal(await page.evaluate(id => WaffleNavHost.doc().items.filter(i => i.kind === "part" && i.def === id).at(-1).value, def), "REFRESHED", "it places the refreshed project's component");
  await anotherProjectEnds(page, armPlacement, "the placement");
}

async function wire(page) {
  await page.evaluate(() => WaffleNavHost.setTool("route"));
  const wires = await count(page, "wire");
  await page.mouse.click(...await at(page, .3, .95));
  await page.mouse.click(...await at(page, .4, .95));
  await otherWindowEdit(page);
  assert.equal(await state(page), "route", "another window's edit keeps a wire in progress");
  const n = await page.evaluate(() => window.__refreshes);
  await page.keyboard.press("Escape");
  await refreshed(page, n + 1);
  assert.equal(await count(page, "wire"), wires + 1, "the wire placed before the edit is drawn");
  await anotherProjectEnds(page, async page => {
    await page.evaluate(() => WaffleNavHost.setTool("route"));
    await page.mouse.click(...await at(page, .3, .9));
    await page.mouse.click(...await at(page, .4, .9));
  }, "a wire in progress");
}

async function stamp(page) {
  // The first rubber stamp of the session loads the paste planner it needs (paste-special.js start).
  assert.equal(await page.evaluate(() => !!globalThis.WafflePastePlan), false, "the paste planner is not loaded yet");
  await page.evaluate(() => {
    const h = WaffleNavHost, part = h.doc().items.find(i => i.kind === "part");
    h.select([part.id], part.id);
    h.act("copy");
  });
  await page.waitForFunction(() => WaffleNavHost.clipboard());
  const armStamp = async page => {
    await page.evaluate(() => WaffleNavHost.act("rubber-stamp"));
    await page.waitForFunction(() => WaffleNavHost.tool() === "paste");
  };
  await armStamp(page);
  const parts = await count(page, "part");
  await page.mouse.click(...await at(page, .2, .9));
  await refreshed(page, 1);
  assert.equal(await state(page), "paste", "the refresh of a stamped copy keeps the rubber stamp");
  await page.mouse.click(...await at(page, .3, .9));
  await refreshed(page, 2);
  assert.deepEqual([await state(page), await count(page, "part")], ["paste", parts + 2], "the next click stamps into the refreshed sheet");
  await anotherProjectEnds(page, armStamp, "the rubber stamp");
}

async function channelCards(page) {
  await page.evaluate(async () => {
    await WaffleLazy.need("WaffleSchChannels");
    const H = WaffleNavHost, C = WaffleSchChannels, p = H.project(), d = H.doc(), defs = H.defs();
    // A group made in the owner's window, then shown here.
    const plan = C.buildPlan(p, d, defs, d.items.filter(i => i.kind === "part").slice(0, 2).map(i => i.id), {count: 2, prefix: "CH", layout: "row", designatorMode: "suffix", wrapFrames: true});
    C.applyPlan(p, d, plan, {defs});
    window.__main = JSON.parse(JSON.stringify(p));
    await window.__refresh();
  });
  const card = page.locator(".sch-channels-card");
  const armCard = async page => {
    await page.evaluate(() => { const g = WaffleNavHost.doc().channelGroups[0]; WaffleSchChannels.openGroupPopover(g.id, g.channels[0].id); });
    await card.waitFor();
  };
  await armCard(page);
  const n = await page.evaluate(() => window.__refreshes);
  await card.locator('.ui-segment:has-text("Column")').click();
  await refreshed(page, n + 1);
  await page.waitForTimeout(100);
  assert.deepEqual([await card.isVisible(), await page.evaluate(() => WaffleNavHost.doc().channelGroups[0].layout)], [true, "col"], "the group card stays open after its own edit");
  await otherWindowEdit(page);
  await page.waitForTimeout(100);
  assert.equal(await card.isVisible(), true, "another window's edit keeps the group card");
  await anotherProjectEnds(page, armCard, "the group card");
}

async function repeater(page) {
  await page.evaluate(() => WaffleLazy.need("WaffleSchChannels"));
  await page.evaluate(() => WaffleSchChannels.startPicker());
  await page.mouse.click(...await at(page, .15, .2));
  await otherWindowEdit(page);
  assert.deepEqual(await page.evaluate(() => [WaffleSchChannels.active(), WaffleNavHost.canvas().style.cursor]), [true, "crosshair"], "another window's edit keeps the channel picker");
  await page.evaluate(() => WaffleSchChannels.cancel());
  // The repeater for two parts.
  await page.evaluate(() => {
    const h = WaffleNavHost, ids = h.doc().items.filter(i => i.kind === "part").slice(0, 2).map(i => i.id);
    h.select(ids, ids[0]);
    h.act("sch-repeat-channels");
  });
  const card = page.locator(".sch-channels-card");
  await card.waitFor();
  // Another window gives every part a new value: the channels repeat the refreshed sheet.
  const parts = await page.evaluate(() => {
    const sheet = window.__main.documents.find(d => d.id === WaffleNavHost.currentId()), parts = sheet.items.filter(i => i.kind === "part");
    for (const part of parts) part.value = "REFRESHED";
    return parts.length;
  });
  await otherWindowEdit(page);
  assert.equal(await card.isVisible(), true, "another window's edit keeps the repeater");
  const n = await page.evaluate(() => window.__refreshes);
  await card.locator("button", {hasText: /^Repeat \d/}).click();
  await refreshed(page, n + 1);
  assert.equal(await page.evaluate(() => WaffleNavHost.doc().channelGroups?.length), 1, "the repeater repeats into the refreshed sheet");
  assert.ok(await page.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "part" && i.value === "REFRESHED").length) > parts, "its channels copy the refreshed parts");
  await anotherProjectEnds(page, async page => {
    await page.evaluate(() => WaffleSchChannels.startPicker());
    await page.mouse.click(...await at(page, .15, .2));
    assert.equal(await page.evaluate(() => WaffleSchChannels.active()), true, "the picker is in hand");
  }, "the channel picker");
}

// A panel kept through refreshes: open(page) shows it, isOpen(page) reads whether it is still there.
// answer(page) answers the question that leaving it asks, if it asks one.
async function anotherProjectCloses(page, open, isOpen, what, answer) {
  await open(page);
  await Promise.all([switchTab(page, 1), answer?.(page)]);
  assert.equal(await isOpen(page), false, "a tab switch to another project closes " + what);
  await switchTab(page, 0);
  await open(page);
  await Promise.all([otherProject(page), answer?.(page)]);
  assert.equal(await isOpen(page), false, "a replace by another project closes " + what);
}

async function tableEditor(page) {
  const isOpen = page => page.evaluate(() => !!document.querySelector("dialog.table-editor[open]"));
  await page.evaluate(async () => {
    await WaffleLazy.need(["WaffleSheetWidgets", "WaffleTableEditor"]);
    await WafflePrefs.set("butter.tables", true);
    const table = WaffleTableData.upgrade(WaffleSheetWidgets.make("table", [12, 20]));
    window.__main.documents.find(d => d.id === WaffleNavHost.currentId()).items.push(table);
    await window.__refresh();
    window.__table = table.id;
  });
  const open = async page => {
    await page.evaluate(() => WaffleTableEditor.open(WaffleNavHost, WaffleNavHost.currentId(), window.__table));
    await page.locator("dialog.table-editor[open]").waitFor();
  };
  await open(page);
  const n = await page.evaluate(() => window.__refreshes);
  const cell = page.getByRole("textbox", {name: "Cell contents or formula"});
  await cell.fill("Refreshed");
  await cell.press("Enter");
  await refreshed(page, n + 1);
  assert.equal(await isOpen(page), true, "the refresh of a cell typed in the table editor keeps it");
  await otherWindowEdit(page);
  assert.equal(await isOpen(page), true, "another window's edit keeps the table editor");
  assert.ok(await page.evaluate(() => document.querySelector("dialog.table-editor[open] .table-grid")?.textContent.includes("Refreshed")), "it shows the refreshed table");
  await page.evaluate(() => document.querySelector("dialog.table-editor[open]").close());
  await anotherProjectCloses(page, open, isOpen, "the table editor");
}

// The widget editor of a simple table: its upgrade goes to the owner, and the full table arrives with the refresh.
async function tableUpgrade(page) {
  const widgetOpen = page => page.evaluate(() => !!document.querySelector("dialog.sw-editor[open]"));
  const isOpen = page => page.evaluate(() => !!document.querySelector("dialog.table-editor[open]"));
  await page.evaluate(async () => {
    await WaffleLazy.need(["WaffleSheetWidgets", "WaffleSheetWidgetEditor"]);
    await WafflePrefs.set("butter.tables", true);
    const table = WaffleSheetWidgets.make("table", [12, 20]);
    window.__main.documents.find(d => d.id === WaffleNavHost.currentId()).items.push(table);
    await window.__refresh();
    window.__table = table.id;
  });
  const open = async page => {
    await page.evaluate(() => WaffleSheetWidgetEditor.open(window.__table));
    await page.locator("dialog.sw-editor[open]").waitFor();
  };
  await open(page);
  await otherWindowEdit(page);
  await page.waitForTimeout(100);
  assert.equal(await widgetOpen(page), true, "another window's edit keeps the widget editor");
  const n = await page.evaluate(() => { window.__latency = 300; return window.__refreshes; });
  await page.locator("dialog.sw-editor[open]").getByRole("button", {name: "Upgrade to full table"}).click();
  await refreshed(page, n + 1);
  await page.locator("dialog.table-editor[open]").waitFor();
  assert.deepEqual([await isOpen(page), await widgetOpen(page)], [true, false], "the upgrade opens the table editor on the refreshed table");
  assert.equal(await page.evaluate(() => { window.__latency = 0; return WaffleNavHost.doc().items.find(i => i.id === window.__table).widget.state.tableVersion; }), 1, "the table is upgraded");
  await page.evaluate(() => document.querySelector("dialog.table-editor[open]").close());
  // Another project closes the widget editor, once the question about its changes is answered (leave-project.js).
  const discard = page => page.getByRole("dialog", {name: "Discard the changes in the open sheet widget editor?", exact: true}).getByRole("button", {name: "Discard", exact: true}).click();
  await page.evaluate(async () => {
    const sheet = window.__main.documents.find(d => d.id === WaffleNavHost.currentId());
    sheet.items.push({...WaffleSheetWidgets.make("table", [40, 20]), id: "simple-table"});
    await window.__refresh();
    window.__table = "simple-table";
  });
  await anotherProjectCloses(page, open, widgetOpen, "the widget editor", discard);
}

async function testpointManager(page) {
  await page.evaluate(() => WaffleNavHost.selectDocument(WaffleNavHost.project().documents.find(d => d.kind === "pcb").id)); // (a sheet's window hands it over)
  const open = async page => { await page.evaluate(() => WaffleNavHost.act("testpoint-manager")); await page.locator("dialog.tpm-dialog[open]").waitFor(); };
  const isOpen = page => page.evaluate(() => !!document.querySelector("dialog.tpm-dialog[open]"));
  await open(page);
  await otherWindowEdit(page);
  assert.equal(await isOpen(page), true, "another window's edit keeps the Testpoint Manager");
  // Asked for again in the moment it closes, it opens.
  assert.equal(await page.evaluate(() => {
    document.querySelector("dialog.tpm-dialog[open]").close(); WaffleNavHost.act("testpoint-manager");
    return !!document.querySelector("dialog.tpm-dialog[open]");
  }), true, "the Testpoint Manager opens while the last one is closing");
  await page.evaluate(() => document.querySelector("dialog.tpm-dialog[open]").close());
  await page.waitForFunction(() => !document.querySelector("dialog.tpm-dialog"));
  await anotherProjectCloses(page, open, isOpen, "the Testpoint Manager");
}

async function palette(page) {
  const open = async page => {
    await page.evaluate(() => WaffleNavHost.act("command-palette"));
    await page.locator("dialog#palette[open] input").first().fill("zoom");
  };
  const isOpen = page => page.evaluate(() => !!document.querySelector("dialog#palette[open]"));
  await open(page);
  await otherWindowEdit(page);
  assert.deepEqual(await page.evaluate(() => [!!document.querySelector("dialog#palette[open]"), document.querySelector("dialog#palette input")?.value]),
    [true, "zoom"], "another window's edit keeps the command palette and its query");
  await page.keyboard.press("Escape");
  await anotherProjectCloses(page, open, isOpen, "the command palette");
}

async function netlistView(page) {
  const open = async page => { await page.evaluate(async () => (await WaffleLazy.need("WaffleNetlistView")).open(WaffleNavHost)); await page.locator(".netlist-document:visible code").waitFor(); };
  const isOpen = page => page.evaluate(() => WaffleDocViews.isOpen("netlist"));
  await open(page);
  // Another window renames a part: the netlist shows the refreshed project.
  const ref = await page.evaluate(() => {
    const part = window.__main.documents.find(d => d.id === WaffleNavHost.currentId()).items.find(i => i.kind === "part");
    part.ref = "R977"; return part.ref;
  });
  await otherWindowEdit(page);
  assert.equal(await isOpen(page), true, "another window's edit keeps the netlist view");
  await page.evaluate(() => WaffleDocViews.show("netlist"));
  await page.waitForFunction(ref => document.querySelector(".netlist-document code")?.textContent.includes(ref), ref);
  await anotherProjectCloses(page, open, isOpen, "the netlist view");
}

async function connectionLocation(page) {
  const open = page => page.evaluate(async () => {
    const C = await WaffleLazy.need("WaffleConnectionPreview"), id = WaffleNavHost.currentId();
    C.restoreLocation({entry: {docId: id, itemId: "sheet-symbol", entryId: "entry-2"}});
  });
  const location = page => page.evaluate(() => WaffleConnectionPreview.location());
  await open(page);
  const kept = await location(page);
  await otherWindowEdit(page);
  assert.deepEqual(await location(page), kept, "another window's edit keeps the chosen sheet entry");
  await anotherProjectCloses(page, open, async page => !!(await location(page)).entry, "the chosen sheet entry");
}

module.exports = async function mirrorWindowTools(browser, {app = path.join(__dirname, "../../app")} = {}) {
  for (const scenario of [placement, wire, stamp, repeater, channelCards, tableEditor, tableUpgrade, testpointManager, palette, netlistView, connectionLocation]) {
    const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
    const errors = [];
    page.on("pageerror", e => errors.push(e.message));
    page.setDefaultTimeout(10000);
    try {
      await page.goto(pathToFileURL(path.join(app, "index.html")).href);
      await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
      await page.waitForFunction(() => WaffleNavHost?.project?.()?.documents?.some(d => d.kind === "schematic") && !document.querySelector("dialog.sp-dialog[open]"));
      await page.evaluate(async () => {
        await WaffleLazy.need(["WafflePrefs"]); WafflePrefs.set("checks.liveErc", false); globalThis.WaffleCamera?.setPref?.("camera.animate", false);
        const h = WaffleNavHost, d = h.project().documents.find(x => x.kind === "schematic");
        if (h.doc().id !== d.id) await h.selectDocument(d.id);
        h.act("fit");
        // A second open project whose sheet has this one's id: a tab switch to it keeps the document id.
        const first = h.activeProjectId(), sheet = h.currentId();
        if (!await h.openProject({...JSON.parse(JSON.stringify(h.project())), id: "second-project", name: "Second"}, {forceNewSlot: true, dirty: false})) throw Error("open refused");
        await h.selectDocument(sheet);
        window.__projects = [first, h.activeProjectId()];
        if (!await h.activateProject(first)) throw Error("switch refused");
      });
      await becomeMirror(page);
      await scenario(page);
      assert.deepEqual(errors, []);
    } catch (e) { e.message = scenario.name + ": " + e.message; throw e; }
    finally { await page.close(); }
  }
  console.log("PASS secondary window tools: placement, a wire in progress, a rubber stamp, the channel picker, the repeater, the group card, the table editor, the widget editor and its table upgrade, the Testpoint Manager, the command palette, the netlist view and the active sheet instance follow refreshes; a tab switch to another project and a replace by one end them");
};
module.exports.becomeMirror = becomeMirror;

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"},
    browser => module.exports(browser, {app: process.argv[2]}),
    error => { console.error(error); process.exitCode = 1; });
}
