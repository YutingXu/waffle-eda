"use strict";
// Canvas cursor ownership (#361) through the real WaffleNavHost: slot layers (gesture > mode > hover > tool),
// Pan, Space held, a pcb-draw handle hover in Select, a panel rail hover and drag, Lasso, Review Annotate,
// split-view panes, and the "tool" event on every tool change.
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
    // The Pan tool shows through a mode slot; a gesture still wins over it.
    h.setCursor("test-mode", "help", {layer: "mode"});
    h.setTool("pan"); out.push(c());
    h.setCursor("test-gesture", "grabbing", {layer: "gesture"}); out.push(c());
    h.clearCursor("test-gesture");
    h.setTool("select"); out.push(c());
    h.clearCursor("test-mode"); out.push(c());
    return out;
  });
  assert.deepEqual(r, ["default", "crosshair", "move", "copy", "move", "help", "grabbing", "help", "move", "default",
    PAN, "grabbing", "help", "default"], "slot layers: gesture > mode > hover > tool, the latest of a layer first");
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
  await page.evaluate(() => WaffleNavHost.clearCursor("test-hover"));
  assert.equal(await cursor(page), "default");
}

async function pcbDrawHandles(page) {
  await go(page, "pcb");
  await page.evaluate(async () => {
    await WaffleLazy.need(["WafflePolygonPour", "WafflePCBDraw"]);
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
  // Annotate's mode cursor outranks the handle hover under it; the hover shows again once Annotate ends.
  await page.evaluate(() => WaffleLazy.need("WaffleReviewAnnotate"));
  await page.evaluate(() => WaffleReviewAnnotate.toggle(true));
  await page.evaluate(() => WaffleNavHost.select(["cursor-poly"]));
  await page.mouse.move(...vertex, {steps: 3});
  assert.ok(["crosshair", "pointer"].includes(await cursor(page)), "a mode cursor outranks a handle hover");
  await page.evaluate(() => WaffleReviewAnnotate.toggle(false));
  assert.equal(await cursor(page), "move", "the handle hover under it shows again");
  await page.mouse.move(...inside, {steps: 3});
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
  // Escape (a switch to Select) during a rail drag keeps the drag's own cursor while the drag lasts.
  await page.mouse.down();
  await tool(page, "select");
  assert.ok(await page.evaluate(() => !!WafflePanelUI.state.drag), "the rail drag is still active");
  assert.equal(await cursor(page), resize, "a tool reset leaves the panel drag cursor to its owner");
  await page.mouse.up();
  await go(page, "pcb");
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
  await command(page, "split-toggle");
  await page.waitForFunction(() => WaffleNavHost.panes().length === 1);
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
    for (const scenario of [slots, panAndSpace, pcbDrawHandles, lasso, annotate, toolEvents, split, panelRails]) {
      try { await scenario(page); }
      catch (e) { e.message = scenario.name + ": " + e.message; throw e; }
    }
    assert.deepEqual(errors, []);
  } finally {
    await page.close();
  }
  console.log("PASS canvas cursor ownership: slot layers, Pan, Space, pcb-draw handles, panel rails, Lasso, Annotate, tool events and split panes");
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"},
    browser => module.exports(browser, {app: process.argv[2]}),
    error => { console.error(error); process.exitCode = 1; });
}
