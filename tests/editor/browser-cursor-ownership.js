"use strict";
// Canvas cursor ownership (#361) through the real WaffleNavHost: slot layers (gesture > mode > hover > tool),
// Pan, Space held, a pcb-draw handle hover in Select, a meander grip, a panel rail hover and drag, Lasso, Review Annotate,
// a same-project refresh, split-view panes, and the "tool" event on every tool change.
// Run: node tests/editor/browser-cursor-ownership.js (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const PAN = "var(--ui-cursor-pan)", PANNING = "var(--ui-cursor-panning)";
const cursor = page => page.evaluate(() => WaffleNavHost.canvas().style.cursor);
const paneCursors = page => page.evaluate(() => WaffleNavHost.panes().map(p => (p.active ? "*" : "") + p.canvas.style.cursor));
const command = (page, action) => page.evaluate(a => window.dispatchEvent(new CustomEvent("atrium-command", {detail: a})), action);
const screen = (page, world) => page.evaluate(p => {
  const h = WaffleNavHost, r = h.canvas().getBoundingClientRect(), s = h.view().worldToScreen(p);
  return [r.left + s[0], r.top + s[1]];
}, world);
const paneCentre = (page, index) => page.evaluate(i => {
  const r = WaffleNavHost.panes()[i].canvas.getBoundingClientRect();
  return [r.left + r.width / 2, r.top + r.height / 2];
}, index);
const go = (page, kind) => page.evaluate(async k => {
  const h = WaffleNavHost, d = h.project().documents.find(x => x.kind === k);
  if (h.doc().id !== d.id) await h.selectDocument(d.id);
}, kind);
const tool = (page, t) => page.evaluate(t => WaffleNavHost.setTool(t), t);
// The refresh a workspace window's mirror makes after every edit (project-window-client.js).
const mirror = page => page.evaluate(async () => {
  const h = WaffleNavHost;
  if (!await h.replaceProject(structuredClone(h.project()), {force: true, dirty: false, workspaceMirror: true, document: h.currentId()})) throw Error("mirror refresh refused");
});

async function slots(page) {
  await go(page, "pcb");
  const r = await page.evaluate(() => {
    const h = WaffleNavHost, c = () => h.canvas().style.cursor, out = [];
    h.setTool("select"); out.push(c());
    h.setTool("route"); out.push(c());
    h.setTool("select");
    h.setCursor("test-hover", "move"); out.push(c());
    h.setCursor("test-hover-2", "copy"); out.push(c());
    h.clearCursor("test-hover-2"); out.push(c());
    h.setCursor("test-mode", "help", {layer: "mode"}); out.push(c());
    h.setCursor("test-gesture", "grabbing", {layer: "gesture"}); out.push(c());
    h.clearCursor("test-gesture"); out.push(c());
    h.clearCursor("test-mode"); out.push(c());
    h.clearCursor("test-hover"); out.push(c());
    // The Pan tool shows through a hover slot, not through a mode (a Lasso started under Pan) or a gesture.
    h.setTool("pan"); h.setCursor("test-hover", "move"); out.push(c());
    h.setCursor("test-mode", "help", {layer: "mode"}); out.push(c());
    h.setCursor("test-gesture", "grabbing", {layer: "gesture"}); out.push(c());
    h.clearCursor("test-gesture"); h.clearCursor("test-mode"); out.push(c());
    h.clearCursor("test-hover"); h.setTool("select"); out.push(c());
    return out;
  });
  assert.deepEqual(r, ["default", "crosshair", "move", "copy", "move", "help", "grabbing", "help", "move", "default",
    PAN, "help", "grabbing", PAN, "default"], "slot layers: gesture > mode > hover > tool, the latest of a layer first");
}

async function panAndSpace(page) {
  await go(page, "pcb");
  await tool(page, "pan");
  const [x, y] = await paneCentre(page, 0);
  await page.mouse.move(x, y);
  assert.equal(await cursor(page), PAN);
  await page.mouse.down();
  await page.mouse.move(x + 40, y + 20, {steps: 4});
  assert.equal(await cursor(page), PANNING, "a Pan drag shows the grabbing hand");
  await page.mouse.up();
  assert.equal(await cursor(page), PAN, "the Pan tool cursor returns after the drag");
  await tool(page, "select");
  assert.equal(await cursor(page), "default");
  // Space held changes no cursor (as on main): a hover cursor stays through it and after.
  await page.evaluate(() => { WaffleNavHost.canvas().focus(); WaffleNavHost.setCursor("test-hover", "move"); });
  await page.keyboard.down("Space");
  assert.equal(await cursor(page), "move", "Space held keeps the hover cursor");
  await page.keyboard.up("Space");
  assert.equal(await cursor(page), "move", "the hover cursor is still there after Space");
  // A right press keeps the hover until it moves into a pan.
  await page.mouse.move(x, y);
  await page.evaluate(() => WaffleNavHost.setCursor("test-hover", "move"));
  await page.mouse.down({button: "right"});
  assert.equal(await cursor(page), "move", "a right press that has not moved keeps the hover cursor");
  await page.mouse.move(x + 40, y + 20, {steps: 4});
  assert.equal(await cursor(page), PANNING, "a right drag pans");
  await page.mouse.up({button: "right"});
  assert.equal(await cursor(page), "default", "the pan ended the hover");
}

async function pcbDrawHandles(page) {
  await go(page, "pcb");
  await page.evaluate(async () => {
    await WaffleLazy.need(["WafflePolygonPour", "WafflePCBDrawUI"]);
    const h = WaffleNavHost, d = h.doc();
    h.edit(() => d.items.push(WafflePolygonPour.make([[0, 0], [20, 0], [20, 20], [0, 20]], {id: "cursor-poly", kind: "polygon", name: "GND_CURSOR", net: "GND", layer: "Top", pourIndex: 99})));
    const v = h.view();
    v.restoreCamera({...v.camera(), cx: 10, cy: 10, scale: 12});
    h.setTool("select"); h.select(["cursor-poly"]); h.redraw();
  });
  const vertex = await screen(page, [20, 20]), mid = await screen(page, [10, 20]), inside = await screen(page, [10, 10]);
  await page.mouse.move(...inside);
  await page.mouse.move(...vertex, {steps: 3});
  assert.equal(await cursor(page), "move", "a vertex handle of the selected polygon shows move in Select");
  await page.mouse.move(...mid, {steps: 3});
  assert.equal(await cursor(page), "copy", "an edge midpoint handle shows copy");
  await page.mouse.move(...inside, {steps: 3});
  assert.equal(await cursor(page), "default", "off the handles the Select cursor returns");
  await page.mouse.move(...vertex, {steps: 3});
  assert.equal(await cursor(page), "move");
  await page.mouse.move(5, 5);
  assert.equal(await cursor(page), "default", "a hover cursor ends when the pointer leaves the canvas");
  // Annotate's mode cursor outranks the handle hover under it; the hover shows again once Annotate ends.
  await page.evaluate(() => WaffleLazy.need("WaffleReviewAnnotate"));
  await page.evaluate(() => WaffleReviewAnnotate.toggle(true));
  await page.evaluate(() => WaffleNavHost.select(["cursor-poly"]));
  await page.mouse.move(...vertex, {steps: 3});
  assert.ok(["crosshair", "pointer"].includes(await cursor(page)), "a mode cursor outranks a handle hover");
  await page.evaluate(() => WaffleReviewAnnotate.toggle(false));
  assert.equal(await cursor(page), "move", "the handle hover under it shows again");
  await page.mouse.move(...inside, {steps: 3});
  // A vertex drag that loses its pointer capture ends, and its cursor with it.
  const before = await page.evaluate(() => JSON.stringify(WaffleNavHost.doc().items.find(i => i.id === "cursor-poly").points));
  await page.mouse.move(...vertex, {steps: 3});
  await page.mouse.down();
  await page.mouse.move(vertex[0] + 6, vertex[1] + 6, {steps: 3});
  assert.ok(await page.evaluate(() => { const c = WaffleNavHost.canvas(), id = [0, 1, 2].find(n => c.hasPointerCapture(n)); if (id !== undefined) c.releasePointerCapture(id); return id !== undefined; }), "the vertex drag holds the pointer");
  await page.mouse.move(...inside, {steps: 3});
  assert.equal(await cursor(page), "default", "a lost pointer capture ends the vertex drag and its cursor");
  await page.mouse.up();
  assert.equal(await page.evaluate(() => JSON.stringify(WaffleNavHost.doc().items.find(i => i.id === "cursor-poly").points)), before, "a lost pointer capture cancels the vertex drag");
  // A vertex drag keeps its cursor through Space held mid-drag.
  await page.mouse.move(...vertex, {steps: 3});
  await page.mouse.down();
  await page.mouse.move(vertex[0] + 6, vertex[1] + 6, {steps: 3});
  await page.keyboard.down("Space");
  await page.keyboard.up("Space");
  assert.equal(await cursor(page), "move", "a vertex drag keeps its cursor after Space");
  await page.mouse.up();
  await page.evaluate(() => { const h = WaffleNavHost, d = h.doc(); h.select([]); h.edit(() => { d.items = d.items.filter(i => i.id !== "cursor-poly"); }); });
}

async function panelRails(page) {
  await page.evaluate(async () => {
    await WaffleLazy.need(["WafflePanel", "WafflePanelUI"]);
    const h = WaffleNavHost, project = structuredClone(h.project());
    project.documents.push(WafflePanel.create(project, {board: project.documents.find(d => d.kind === "pcb").id}));
    await h.replaceProject(project, {force: true, dirty: false});
  });
  await go(page, "panel");
  await page.waitForFunction(() => WaffleNavHost.doc().kind === "panel" && WafflePanelUI.state.G?.rails?.length > 0);
  const rail = await page.evaluate(() => WafflePanelUI.handles(WafflePanelUI.state.G).find(h => h.kind === "rail"));
  const at = await screen(page, rail.at), resize = rail.side === "top" || rail.side === "bottom" ? "ns-resize" : "ew-resize";
  const [x, y] = await paneCentre(page, 0);
  await page.mouse.move(x, y);
  await page.mouse.move(...at, {steps: 3});
  assert.equal(await cursor(page), resize, "a panel rail handle shows its resize cursor");
  await tool(page, "pan");
  assert.equal(await cursor(page), PAN, "Pan owns the panel canvas");
  await page.mouse.move(at[0] + 1, at[1], {steps: 2});
  assert.equal(await cursor(page), PAN, "a panel hover does not take the cursor from Pan");
  await tool(page, "select");
  await page.mouse.move(...at, {steps: 2});
  assert.equal(await cursor(page), resize);
  // A rail drag keeps its cursor until the release. Escape or a change of tool puts the rail back before that.
  const panel = () => page.evaluate(() => JSON.stringify(WaffleNavHost.doc().panel));
  const dragging = () => page.evaluate(() => !!WafflePanelUI.state.drag);
  for (const how of ["release", "Escape", "tool"]) {
    const params = await panel();
    await page.mouse.move(...at, {steps: 2});
    await page.mouse.down();
    await page.mouse.move(at[0] + 30, at[1] + 30, {steps: 4});
    assert.equal(await dragging(), true, how + ": the rail drag lasts while the button is held");
    assert.equal(await cursor(page), resize, how + ": the rail drag keeps its cursor");
    if (how === "Escape") await page.keyboard.press("Escape");
    if (how === "tool") await tool(page, "select");
    assert.equal(await dragging(), how === "release", how + ": what ends the drag");
    await page.mouse.up();
    assert.equal(await panel() === params, how !== "release", how + ": only a release resizes the rail");
    await tool(page, "pan");
    assert.equal(await cursor(page), PAN, how + ": the drag gives its cursor back");
    await tool(page, "select");
    if (how === "release") await command(page, "undo");
  }
  // With the Pan tool, or Space held, a press on a rail pans as the cursor says (pcb-draw handles do the same).
  const camera = () => page.evaluate(() => WaffleNavHost.view().camera().cx);
  for (const how of ["pan", "space"]) {
    const params = await panel(), cx = await camera(), from = await screen(page, rail.at);
    if (how === "pan") await tool(page, "pan");
    else { await page.evaluate(() => WaffleNavHost.canvas().focus()); await page.keyboard.down("Space"); }
    await page.mouse.move(...from);
    await page.mouse.down();
    await page.mouse.move(from[0] + 30, from[1] + 30, {steps: 4});
    await page.mouse.up();
    if (how === "pan") await tool(page, "select"); else await page.keyboard.up("Space");
    assert.equal(await panel(), params, how + ": a press on a rail does not resize the panel");
    assert.notEqual(await camera(), cx, how + ": a press on a rail pans");
  }
  // A refresh of the same project (a workspace window's mirror) keeps the panel selection.
  const cell = await page.evaluate(() => { const b = WafflePanelUI.state.G.instances[0].box; return [(b[0] + b[2]) / 2, (b[1] + b[3]) / 2]; });
  await page.mouse.click(...await screen(page, cell));
  const sel = await page.evaluate(() => WafflePanelUI.state.sel);
  assert.ok(sel, "a click picks a panel cell");
  await mirror(page);
  assert.equal(await page.evaluate(() => WafflePanelUI.state.sel), sel, "a same-project refresh keeps the panel selection");
  await go(page, "pcb");
}

// A meander grip drag (WaffleLength stands in with one grip) holds its gesture cursor and gives it back on release.
async function meanderGrip(page) {
  await go(page, "pcb");
  await page.evaluate(async () => {
    await WaffleLazy.need("WaffleLengthUI");
    const h = WaffleNavHost, d = h.doc(), real = WaffleLength;
    window.meanderTest = {real, tuning: d.lengthTuning, armed: false};
    globalThis.WaffleLength = {...real, meanderItems: () => [],
      resizeAt: () => window.meanderTest.armed ? {meanderId: "cursor-meander", handle: "amplitude", def: {id: "cursor-meander", source: {a: [0, 0], b: [1, 0]}}} : null,
      beginResize: () => ({meanderId: "cursor-meander", overlay: () => null, move: () => null, commit: () => null, copper: () => [], cancel() {}})};
    d.lengthTuning = {version: 1, groups: [], targets: {}, meanders: [{id: "cursor-meander"}]};
    h.setTool("select"); h.select([d.items[0].id]);
  });
  const [x, y] = await paneCentre(page, 0);
  await page.mouse.move(x, y);
  await page.evaluate(() => { window.meanderTest.armed = true; });
  await page.mouse.down();
  await page.evaluate(() => { window.meanderTest.armed = false; });
  try {
    assert.deepEqual(await page.evaluate(() => [WaffleNavHost.liveTool()?.name, WaffleNavHost.canvas().style.cursor]), ["meander resize", "ns-resize"], "a meander grip press shows its resize cursor");
    await page.mouse.up();
    assert.equal(await cursor(page), "default", "the meander resize gives the cursor back on release");
  } finally {
    await page.evaluate(() => { const t = window.meanderTest; globalThis.WaffleLength = t.real; WaffleNavHost.doc().lengthTuning = t.tuning; WaffleNavHost.select([]); });
  }
}

async function lasso(page) {
  await go(page, "pcb");
  await page.evaluate(() => WaffleLazy.need("WaffleLasso"));
  await page.evaluate(() => WaffleLasso.start());
  assert.equal(await cursor(page), "crosshair", "Lasso shows its crosshair");
  await tool(page, "pan");
  assert.deepEqual(await page.evaluate(() => [WaffleLasso.active(), WaffleNavHost.canvas().style.cursor]), [false, PAN], "a tool change ends Lasso and Pan owns the cursor");
  await tool(page, "select");
  await page.evaluate(() => WaffleLasso.start());
  await page.evaluate(() => WaffleLasso.cancel());
  assert.equal(await cursor(page), "default", "Lasso cancel gives the cursor back to Select");
  // The schematic channel picker (Repeat as Channels) holds a mode slot the same way.
  await go(page, "schematic");
  await page.evaluate(() => WaffleLazy.need("WaffleSchChannels"));
  await page.evaluate(() => WaffleSchChannels.startPicker());
  assert.equal(await cursor(page), "crosshair", "the channel picker shows its crosshair");
  await page.evaluate(() => WaffleSchChannels.cancel());
  assert.equal(await cursor(page), "default", "the channel picker gives the cursor back");
  await go(page, "pcb");
}

async function annotate(page) {
  await go(page, "pcb");
  await page.evaluate(() => WaffleLazy.need("WaffleReviewAnnotate"));
  await page.evaluate(() => WaffleReviewAnnotate.toggle(true));
  assert.equal(await cursor(page), "crosshair", "Annotate shows its crosshair");
  await tool(page, "pan");
  assert.deepEqual(await page.evaluate(() => [document.body.classList.contains("is-annotating"), WaffleNavHost.canvas().style.cursor]), [false, PAN], "a tool change ends Annotate and Pan owns the cursor");
  await tool(page, "select");
  assert.equal(await cursor(page), "default", "no Annotate crosshair is left behind");
  await page.evaluate(() => WaffleReviewAnnotate.toggle(true));
  await page.evaluate(() => WaffleReviewAnnotate.toggle(false));
  assert.equal(await cursor(page), "default", "Annotate off gives the cursor back to Select");
}

// A refresh of the same project (a workspace window's mirror, after every edit there) keeps Annotate, its open
// composer and a Lasso, with their crosshair.
async function mirrorRefresh(page) {
  await go(page, "pcb");
  await page.evaluate(() => { WaffleReviewAnnotate.toggle(true); WaffleReviewAnnotate.commentOn(null, WaffleNavHost.view().screenToWorld([200, 200])); });
  const composer = () => page.evaluate(() => [WaffleReviewAnnotate.isOn(), !!WaffleReviewAnnotate.state().locked, !!document.querySelector(".ann-composer:not([hidden])")]);
  assert.deepEqual(await composer(), [true, true, true], "the composer opens");
  await mirror(page);
  assert.deepEqual(await composer(), [true, true, true], "a same-project refresh keeps Annotate and its composer");
  assert.equal(await cursor(page), "crosshair");
  await page.evaluate(() => WaffleReviewAnnotate.toggle(false));
  await page.evaluate(() => WaffleLasso.start());
  await mirror(page);
  assert.deepEqual(await page.evaluate(() => [WaffleLasso.active(), WaffleNavHost.canvas().style.cursor]), [true, "crosshair"], "a same-project refresh keeps a Lasso");
  await page.evaluate(() => WaffleLasso.cancel());
  assert.equal(await cursor(page), "default");
  // The Repeat as Channels picker (#381) keeps its first corner through a refresh, then finishes the region.
  await go(page, "schematic");
  await page.evaluate(() => WaffleLazy.need("WaffleSchChannels"));
  await page.evaluate(() => WaffleSchChannels.startPicker());
  // Two corners around most of the fitted sheet, clear of the canvas controls along its edges.
  const corners = await page.evaluate(() => {
    const r = WaffleNavHost.canvas().getBoundingClientRect();
    return [[r.left + r.width * .15, r.top + r.height * .2], [r.left + r.width * .85, r.top + r.height * .85]];
  });
  await page.mouse.click(...corners[0]);
  await mirror(page);
  assert.deepEqual(await page.evaluate(() => [WaffleSchChannels.active(), WaffleNavHost.canvas().style.cursor]), [true, "crosshair"], "a same-project refresh keeps the channel picker");
  await page.mouse.click(...corners[1]);
  await page.locator(".sch-channels-card").waitFor();
  assert.equal(await cursor(page), "default", "the picker gives the cursor back when it opens the repeater");
  await page.evaluate(() => WaffleSchChannels.cancel());
  // A tool chosen right after a refresh, in the same task, still ends it.
  await page.evaluate(() => WaffleSchChannels.startPicker());
  assert.deepEqual(await page.evaluate(async () => {
    const h = WaffleNavHost;
    await h.replaceProject(structuredClone(h.project()), {force: true, dirty: false, workspaceMirror: true, document: h.currentId()});
    h.setTool("route");
    const r = [WaffleSchChannels.active(), h.tool()];
    h.setTool("select");
    return r;
  }), [false, "route"], "a tool chosen after a refresh ends the channel picker");
  // Another project still ends it.
  await page.evaluate(() => WaffleSchChannels.startPicker());
  await page.evaluate(async () => { const h = WaffleNavHost; if (!await h.replaceProject({...structuredClone(h.project()), id: "other-project"}, {force: true, dirty: false})) throw Error("replace refused"); });
  assert.deepEqual(await page.evaluate(() => [WaffleSchChannels.active(), WaffleNavHost.canvas().style.cursor]), [false, "default"], "another project ends the channel picker");
  await go(page, "pcb");
}

async function toolEvents(page) {
  await go(page, "pcb");
  const events = await page.evaluate(async () => {
    const h = WaffleNavHost, seen = [], off = h.on("tool", t => seen.push(t));
    h.setTool("route");
    await h.selectDocument(h.project().documents.find(d => d.kind === "schematic").id);
    off();
    return [seen, h.tool()];
  });
  assert.deepEqual(events, [["route", "select"], "select"], "a document switch that resets the tool emits the change");
  await go(page, "pcb");
}

async function split(page) {
  await go(page, "pcb");
  await command(page, "split-toggle");
  await page.waitForFunction(() => WaffleNavHost.panes().length === 2);
  await page.evaluate(() => { const p = WaffleNavHost.panes(); if (!p[0].active) p[0].canvas.focus(); });
  await page.waitForFunction(() => WaffleNavHost.panes()[0].active);
  await tool(page, "measure");
  assert.deepEqual(await paneCursors(page), ["*crosshair", "default"], "only the active pane shows the tool cursor");
  await page.mouse.click(...await paneCentre(page, 1));
  await page.waitForFunction(() => WaffleNavHost.panes()[1].active);
  assert.equal(await page.evaluate(() => WaffleNavHost.tool()), "select", "a click on the other pane activates it in Select");
  assert.deepEqual(await paneCursors(page), ["default", "*default"], "no stale tool cursor on the pane left behind");
  await tool(page, "measure");
  assert.deepEqual(await paneCursors(page), ["default", "*crosshair"]);
  await tool(page, "select");
  await page.evaluate(() => WaffleLasso.start());
  assert.deepEqual(await paneCursors(page), ["default", "*crosshair"], "Lasso marks only the active pane");
  await page.evaluate(() => WaffleLasso.cancel());
  assert.deepEqual(await paneCursors(page), ["default", "*default"]);
  // Closing the split from the active second pane moves its Lasso, then its Annotate, to the remaining pane.
  await page.evaluate(() => WaffleLasso.start());
  await command(page, "split-toggle");
  await page.waitForFunction(() => WaffleNavHost.panes().length === 1);
  assert.deepEqual(await page.evaluate(() => [WaffleLasso.active(), WaffleNavHost.canvas().style.cursor]), [true, "crosshair"], "a Lasso follows its document to the remaining pane");
  await page.evaluate(() => WaffleLasso.cancel());
  await go(page, "pcb");
  await page.evaluate(() => WaffleReviewAnnotate.toggle(true));
  await command(page, "split-toggle");
  await page.waitForFunction(() => WaffleNavHost.panes().length === 2 && WaffleNavHost.panes()[1].active);
  assert.deepEqual(await paneCursors(page), ["default", "*crosshair"], "Annotate follows to the new active pane");
  await command(page, "split-toggle");
  await page.waitForFunction(() => WaffleNavHost.panes().length === 1);
  assert.deepEqual(await page.evaluate(() => [WaffleReviewAnnotate.isOn(), WaffleNavHost.canvas().style.cursor]), [true, "crosshair"], "Annotate follows to the remaining pane");
  await page.evaluate(() => WaffleReviewAnnotate.toggle(false));
  assert.equal(await cursor(page), "default");
}

module.exports = async function cursorOwnership(browser, {app = path.join(__dirname, "../../app")} = {}) {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(10000);
  try {
    await page.goto(pathToFileURL(path.join(app, "index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => WaffleNavHost?.project?.()?.documents?.some(d => d.kind === "pcb") && !document.querySelector("dialog.sp-dialog[open]"));
    await page.evaluate(async () => { await WaffleLazy.need(["WafflePrefs"]); WafflePrefs.set("checks.liveErc", false); globalThis.WaffleCamera?.setPref?.("camera.animate", false); });
    for (const scenario of [slots, panAndSpace, pcbDrawHandles, meanderGrip, lasso, annotate, mirrorRefresh, toolEvents, split, panelRails]) {
      try { await scenario(page); }
      catch (e) { e.message = scenario.name + ": " + e.message; throw e; }
    }
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
  console.log("PASS canvas cursor ownership: slot layers, Pan, Space, right press, pointer leave, pcb-draw handles and lost capture, meander grip, panel rails, Lasso, Annotate, same-project refresh, tool events and split panes");
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"},
    browser => module.exports(browser, {app: process.argv[2]}),
    error => { console.error(error); process.exitCode = 1; });
}
