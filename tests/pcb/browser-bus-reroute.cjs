"use strict";

const assert = require("node:assert/strict");
const {pathToFileURL} = require("node:url");
const path = require("node:path");

module.exports = async function busReroute(browser) {
  const page = await browser.newPage({viewport:{width:1280, height:880}, reducedMotion:"reduce"});
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    const fixture = await page.evaluate(async () => {
      const h = WaffleNavHost;
      await WaffleLazy.need(["WaffleMultiRoute", "WaffleUndoStore"]);
      WafflePref.set("routing.suggest", false);
      const nets = ["LANE_0", "LANE_1"];
      const pads = nets.map((_, index) => ({
        number:String(index+1), x:0, y:index-.5, layer:"Top", w:.3, h:.3, shape:"round"
      }));
      const def = {id:"watch-bus", name:"Bus contacts", prefix:"J", footprint:{pads, shapes:[]},
        symbol:{pins:pads.map(p => ({number:p.number, name:p.number, x:p.x, y:p.y})), shapes:[]}};
      const project = Waffle.project("Re-route bus after edits", [def]), board = project.documents[1];
      const part = (id, ref, x) => ({id, kind:"part", def:def.id, ref, value:"", x, y:8, angle:0, pinNets:{1:nets[0], 2:nets[1]}});
      board.outline = [[0,0], [30,0], [30,20], [0,20]];
      board.grid = .1;
      board.items.push(part("source", "J1", 6), part("target", "J2", 22));
      project.documents = [board];
      const rules = WaffleRules.create();
      Object.assign(rules.list.find(row => row.type === "clearance"), {gap:.1});
      Object.assign(rules.list.find(row => row.type === "width"), {min:.15, preferred:.15, max:.5});
      rules.netClasses = {WATCH_BUS:nets};
      WaffleRules.store(board, project, rules);
      await h.replaceProject(project, {copy:true, force:true});
      await h.prepareLaunch();
      h.setLayer("Top");
      const d = h.doc();
      h.view().fit(d, h.defs(), "board");
      h.redraw();
      return {nets, originalIds:d.items.map(i => i.id)};
    });

    const canvas = page.locator("#canvas");
    await canvas.focus();
    await page.keyboard.press("KeyP");
    await page.keyboard.press("KeyM");
    const dialog = page.getByRole("dialog", {name:"Interactive bus routing"});
    await dialog.getByLabel("Group").selectOption("class:WATCH_BUS");
    await dialog.getByRole("button", {name:"Start"}).press("Enter");
    await page.waitForFunction(() => WaffleNavHost.tool() === "pick-point");
    const start = await page.evaluate(() => {
      const h = WaffleNavHost, bounds = h.canvas().getBoundingClientRect();
      const [x, y] = h.view().worldToScreen([6, 8]);
      return [bounds.left+x, bounds.top+y];
    });
    await page.mouse.click(...start);
    await page.waitForFunction(() => WaffleNavHost.routeSessionNow()?.bus);
    await page.evaluate(() => {
      const session = WaffleNavHost.routeSessionNow();
      session.move([12, 8]);
      session.click();
      if (!session.complete([22, 8]).done) throw Error("The bus did not reach the target pads.");
    });

    await canvas.focus();
    await page.keyboard.press("Escape");
    const added = () => page.evaluate(ids => {
      const original = new Set(ids);
      return WaffleNavHost.doc().items.filter(i => !original.has(i.id)).map(i => ({id:i.id, net:i.net}));
    }, fixture.originalIds);
    const committed = await added();
    assert.deepEqual([...new Set(committed.map(t => t.net))].sort(), fixture.nets);

    const act = action => page.evaluate(a => WaffleNavHost.act(a), action);
    await act("undo");
    assert.deepEqual(await added(), [], "Undo removes the routed bus");
    await act("redo");
    assert.deepEqual(await added(), committed, "Redo restores the remembered track IDs");

    await page.evaluate(() => {
      const h = WaffleNavHost, part = h.doc().items.find(i => i.id === "target");
      h.edit(() => { part.x += 1; }, "Move target", [part]);
    });
    const hint = page.locator(".bus-route-hint");
    const keep = hint.getByRole("button", {name:"Keep"});
    await keep.waitFor();
    await act("undo");
    await keep.waitFor({state:"detached"});
    await act("redo");
    await keep.click();
    await act("undo");
    await keep.click();
    await act("redo");
    await hint.getByRole("button", {name:"Re-route bus"}).click();

    const rerouted = await added();
    assert.deepEqual([...new Set(rerouted.map(t => t.net))].sort(), fixture.nets);
    const oldIds = new Set(committed.map(t => t.id));
    assert.ok(rerouted.every(t => !oldIds.has(t.id)), "Re-route replaces the remembered copper");
    const landings = await page.evaluate(nets => {
      const h = WaffleNavHost, d = h.doc();
      return nets.filter(net => {
        const pad = WaffleBusRoute.endpoints(d, h.defs(), net).find(e => e.part === "target");
        return pad && d.items.some(i => i.kind === "track" && i.net === net && i.points.some(p => Math.hypot(p[0]-pad.at[0], p[1]-pad.at[1]) < 1e-6));
      });
    }, fixture.nets);
    assert.deepEqual(landings, fixture.nets, "Every lane reaches its moved pad");
    console.log("PASS bus pad moves offer re-route after Undo and Redo and re-route reaches the moved pads");
  } finally {
    await page.close();
  }
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"},
    browser => module.exports(browser),
    error => {console.error(error); process.exitCode = 1;});
}
