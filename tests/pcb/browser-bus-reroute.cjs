"use strict";

const assert = require("node:assert/strict");
const {pathToFileURL} = require("node:url");
const path = require("node:path");

module.exports = async function busReroute(browser) {
  const page = await browser.newPage({viewport:{width:1280, height:880}, reducedMotion:"reduce"});
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.addScriptTag({path:path.join(__dirname, "ddr-board.js")});
    const fixture = await page.evaluate(async () => {
      const h = AtriumNavHost;
      await AtriumLazy.need(["AtriumMultiRoute", "AtriumUndoStore"]);
      AtriumPref.set("routing.suggest", false);
      const {board, defs, BYTE} = makeAtriumDDRBoard();
      const project = Atrium.project("Re-route bus after edits", [...defs.values()]);
      project.documents = [board];
      const rules = board.rules;
      delete board.rules;
      AtriumRules.store(board, project, rules);
      await h.replaceProject(project, {copy:true, force:true});
      await h.prepareLaunch();
      h.setLayer("Top");
      const d = h.doc();
      const fanout = AtriumBusRoute.membersNear(d, h.defs(), BYTE, [18, 25]).map((m, k) => ({
        id:"bus-stub-" + k, kind:"track", net:m.net, layer:"Top", width:.1, points:[m.at, [m.at[0] + .1, m.at[1]]]
      }));
      h.edit(() => d.items.push(...fanout), "Add fanout");
      h.select(fanout.map(t => t.id));
      await AtriumBusRoute.interactive();
      const session = h.routeSessionNow();
      if (!session?.bus) throw Error("The selected fanout did not start a bus route.");
      session.move([26, 24.6]);
      session.click();
      session.move([40, 24.6]);
      session.click();
      if (!session.complete([43, 25]).done) throw Error("The bus did not reach the memory pads.");
      return {byte:BYTE, originalIds:d.items.map(i => i.id)};
    });

    const canvas = page.locator("#canvas");
    await canvas.focus();
    await page.keyboard.press("Escape");
    const added = () => page.evaluate(ids => {
      const original = new Set(ids);
      return AtriumNavHost.doc().items.filter(i => !original.has(i.id)).map(i => ({id:i.id, net:i.net}));
    }, fixture.originalIds);
    const committed = await added();
    assert.deepEqual([...new Set(committed.map(t => t.net))].sort(), fixture.byte.slice().sort());

    const act = action => page.evaluate(a => AtriumNavHost.act(a), action);
    await act("undo");
    assert.deepEqual(await added(), [], "Undo removes the routed bus");
    await act("redo");
    assert.deepEqual(await added(), committed, "Redo restores the remembered track IDs");

    await page.evaluate(() => {
      const h = AtriumNavHost, part = h.doc().items.find(i => i.id === "U2");
      h.edit(() => { part.x += .6; }, "Move memory", [part]);
    });
    const hint = page.locator(".bus-route-hint");
    const keep = hint.getByRole("button", {name:"Keep"});
    await keep.click();
    await act("undo");
    await keep.click();
    await act("redo");
    await hint.getByRole("button", {name:"Re-route bus"}).click();

    const rerouted = await added();
    assert.deepEqual([...new Set(rerouted.map(t => t.net))].sort(), fixture.byte.slice().sort());
    const oldIds = new Set(committed.map(t => t.id));
    assert.ok(rerouted.every(t => !oldIds.has(t.id)), "Re-route replaces the remembered copper");
    const landings = await page.evaluate(nets => {
      const h = AtriumNavHost, d = h.doc();
      return nets.filter(net => {
        const pad = AtriumBusRoute.endpoints(d, h.defs(), net).find(e => e.part === "U2");
        return pad && d.items.some(i => i.kind === "track" && i.net === net && i.points.some(p => Math.hypot(p[0]-pad.at[0], p[1]-pad.at[1]) < 1e-6));
      });
    }, fixture.byte);
    assert.deepEqual(landings, fixture.byte, "Every lane reaches its moved pad");
    console.log("PASS bus pad moves offer re-route after Undo and Redo and re-route reaches the moved pads");
  } finally {
    await page.close();
  }
};
