"use strict";
// Who takes a press where something is drawn over the drawing (WaffleNavCommon.press, app/shell/workbench/nav-common.js).
// Every overlay that answers a press is a row: DRC and ERC markers, insights, the badge of a problem on the other
// document, comment pins, room name tabs, part-group labels, channel pills. Each is tried with an object under it and
// alone, by mouse and by finger:
//   over an object   the object takes the first click, a drag, a finger's drag and a hold and drag; a click on the
//                    selected object, and a tap, open the overlay
//   alone            the overlay takes the press; a finger that drags there pans; an armed tool and something in hand
//                    keep their click
// A room's tab only drags, so over an object it answers nothing, and a tap there selects the object.
// Run: node tests/integration-browser.cjs --step browser-overlay-press
const assert = require("node:assert/strict");
const {open, markers} = require("./browser-problem-hover.js");
const wait = (page, ms) => page.waitForTimeout(ms);

// at: whether the overlay lies at (x, y) of the pane, for the markers of the demo design. opened: what shows it answered.
const MARKERS = {
  "DRC marker": {kind: "drc", at: "WaffleDRCView.markerAt(pane, x, y)", opened: "!!WaffleDRCView.focused()"},
  "ERC marker": {kind: "erc", at: "WaffleSchMarkers.markerAt(pane, x, y)", opened: "!!WaffleSchMarkers.focused()"},
  "insight": {kind: "insight", at: "WaffleInsightsUI.markerAt(pane, x, y) && !WaffleDRCView.markerAt(pane, x, y)", opened: "!!WaffleInsightsUI.cardFor()"},
  "cross badge": {kind: "drc", at: "WaffleChecksCross.badgeAt(h, pane, x, y) && !WaffleDRCView.markerAt(pane, x, y) && !WaffleInsightsUI.markerAt(pane, x, y)", opened: 'h.doc().kind === "schematic"'},
};
// The others lie on a design of three small parts: p1 carries the overlay, p0 is the object under it.
const CARRIED = {
  "comment pin on a board": {doc: "pcb", opened: `!!document.querySelector('.rc-thread[aria-selected="true"]')?.getClientRects().length`},
  "comment pin on a sheet": {doc: "schematic", opened: `!!document.querySelector('.rc-thread[aria-selected="true"]')?.getClientRects().length`},
  "room tab": {doc: "pcb", drags: true, only: "drag", opened: "h.doc().rooms[0].points[0].join() !== '20,16'"},
  "group label": {doc: "pcb", drags: true, opened: "h.selection().join() === 'p1'"},
  "channel pill": {doc: "schematic", opened: `[...document.querySelectorAll(".ui-popover:not([hidden])")].some(n => /channel/i.test(n.textContent))`},
};

// Opens the design of one row, once, then puts p0 under the overlay or away from it.
async function carry(page, name, over) {
  await page.evaluate(async ({name, kind}) => {
    const h = WaffleNavHost, G = 2.54, pcb = kind === "pcb", u = pcb ? 2 : G;
    if (h.project().name === name) return;
    await WaffleLazy.need(["WafflePCBEdit", "WaffleRooms", "WaffleReviewComments", "WaffleReviewCommentsUI", "WaffleSchChannels"]);
    const def = {id: "r", name: "R", prefix: "R", value: "", symbol: {pins: [],
      shapes: [{kind: "path", points: [[-G, -1], [G, -1], [G, 1], [-G, 1]], closed: true, fill: true}]},
      footprint: {pads: [{number: "1", x: 0, y: 0, w: 2, h: 1, shape: "rect", layer: "Top"}], shapes: []}};
    const p = Waffle.project(name, [def]), d = p.documents.find(d => d.kind === kind);
    // Nothing here has a finding, whose marker would lie on the overlay: no open pin, no other document, all on the grid. Nor a designator.
    p.documents = [d]; d.grid = .1;
    d.items = [["p0", 4, 16], ["p1", 14, 10]].map(([id, x, y]) => ({id, kind: "part", def: "r", ref: "", value: "", link: id, x: x * u, y: y * u, pinNets: {}, ...(pcb && {layer: "Top", angle: 0})}));
    if (pcb) d.outline = [[0, 0], [60, 0], [60, 12], [0, 12]];
    if (name === "room tab") d.rooms = [{id: "rm", name: "ROOM WITH A NAME", points: [[20, 16], [40, 16], [40, 24], [20, 24]]}];
    if (name === "group label") d.sync = {clusters: [{name: "Sheet A", ids: ["p1"]}]}; // drawn for parts beside the board
    if (name === "channel pill") d.channelGroups = [{id: "g1", prefix: "CH", startIndex: 1, layout: "row", columns: 2, gap: 5, designatorMode: "suffix", netMode: "suffix", sharedNets: [], wrapFrames: false,
      channels: [{id: "c1", ordinal: 1, label: "CH1", role: "master", dx: 0, dy: 0, members: {p1: "p1"}}]}];
    if (/pin/.test(name)) WaffleReviewComments.add(p, {doc: d.id, anchor: {kind: "point", at: [14 * u, 14 * u]}, text: "Here"});
    await h.openProject(p); await h.selectDocument(d.id);
    h.zoomTo(pcb ? [4, 6, 50, 38] : [0, 0, 24 * G, 20 * G], {margin: .02});
  }, {name, kind: CARRIED[name].doc});
  await wait(page, 100);
  await page.waitForFunction(() => !WaffleMotion?.active());
  return page.evaluate(async ({name, over}) => {
    const h = WaffleNavHost, d = h.doc(), v = h.view(), box = h.canvas().getBoundingClientRect(), pane = h.panes().find(p => p.active);
    const by = (p, dx, dy) => { const s = v.worldToScreen(p); return [s[0] + dx, s[1] + dy]; }, carrier = WaffleNavCommon.itemBox(d, h.defs(), d.items[1]);
    let at = name === "room tab" ? by(d.rooms[0].points[0], 14, -8) : by(carrier, 20, name === "group label" ? -28 : -18);
    if (/pin/.test(name)) {
      at = null;
      for (let y = 40; y < box.height - 40 && !at; y += 3) for (let x = 40; x < box.width - 40 && !at; x += 3)
        if (WaffleReviewCommentsUI.pinAt(pane, box.left + x + 3, box.top + y + 3)) at = [x + 3, y + 3];
    }
    const [x, y] = over ? v.screenToWorld(at) : v.screenToWorld([60, box.height - 60]), i = d.items[0], grid = n => Math.round(n * 10) / 10;
    h.edit(() => { i.x = grid(x); i.y = grid(y); }, "Put p0", [i]);
    h.redraw(); await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    return {at: [box.left + at[0], box.top + at[1]], id: "p0"};
  }, {name, over});
}
// A point of a marker, over an object that can be selected or alone.
async function marker(page, name, over) {
  const {kind, at} = MARKERS[name];
  await markers(page, kind);
  return page.evaluate(({at, over}) => {
    const h = WaffleNavHost, pane = h.panes().find(p => p.active), box = pane.canvas.getBoundingClientRect(), marked = Function("h", "pane", "x", "y", "return " + at);
    for (let y = box.top + 40; y < box.bottom - 40; y += 3) for (let x = box.left + 40; x < box.right - 40; x += 3) {
      if (document.elementFromPoint(x, y) !== pane.canvas || ![[0, 0], [-3, 0], [3, 0], [0, -3], [0, 3]].every(([dx, dy]) => marked(h, pane, x + dx, y + dy))) continue;
      const i = h.hit(pane.canvas, x, y, true)[0], area = i && (i.kind === "polygon" || i.closed || i.fill || WaffleSchObjects.isFrame(i));
      if (over ? i && !area && h.picked(i).length : !i || area) return {at: [x, y], id: i?.id};
    }
    return null;
  }, {at, over});
}

module.exports = async function overlayPress(browser) {
  const {context, page, errors} = await open(browser, {theme: "light", touch: true});
  try {
    const cdp = await context.newCDPSession(page), wrong = [], tried = new Set();
    const touch = (type, ...at) => cdp.send("Input.dispatchTouchEvent", {type, touchPoints: at.map(([x, y]) => ({id: 1, x, y}))});
    const drag = async ([x, y]) => { await page.mouse.move(x, y); await page.mouse.down(); await page.mouse.move(x + 60, y + 50, {steps: 5}); await page.mouse.up(); };
    const finger = async ([x, y], hold = 0) => {
      await touch("touchStart", [x, y]); await wait(page, hold);
      for (let k = 1; k <= 5; k++) await touch("touchMove", [x + 12 * k, y + 10 * k]);
      await touch("touchEnd");
    };
    const tap = async at => { await touch("touchStart", at); await touch("touchEnd"); };
    const pick = id => page.evaluate(id => WaffleNavHost.select([id], id), id);
    const reset = () => page.evaluate(() => {
      const h = WaffleNavHost; h.setTool("select"); h.select([]);
      WaffleDRCView.focus(null); WaffleSchMarkers.focus(null); WaffleInsightsUI.close({instant: true}); globalThis.WaffleDRCInspector?.close?.();
      if (document.querySelector('.rc-thread[aria-selected="true"]')) WaffleReviewCommentsUI.focus(WaffleReviewComments.threads(h.project())[0].id); // the second time lets it go
    });
    const rows = [...Object.keys(MARKERS).map(name => [name, MARKERS[name], marker]), ...Object.keys(CARRIED).map(name => [name, CARRIED[name], carry])];
    for (const [name, row, place] of rows) {
      const look = id => page.evaluate(({id, opened}) => {
        const h = WaffleNavHost, i = h.project().documents.flatMap(d => d.items).find(i => i.id === id);
        return {opened: Function("h", "return " + opened)(h), picked: h.selection().includes(id), item: JSON.stringify(i), camera: JSON.stringify(h.view().camera()), steps: h.undoSteps().history.length};
      }, {id, opened: row.opened});
      // One gesture on a fresh start, and what it must leave: opened, picked, moved (the object) and panned.
      const attempt = async (what, over, act, expected) => {
        await reset();
        const spot = await place(page, name, over);
        if (!spot) return;
        tried.add(name + (over ? " over an object" : " alone"));
        await page.mouse.move(spot.at[0] + 90, spot.at[1] + 70); await page.mouse.move(...spot.at);
        const before = await look(spot.id);
        await act(spot);
        // What a press opens may load first; what it must not do has shown after 120 ms.
        let off, n = 0;
        do {
          await wait(page, 120);
          const after = await look(spot.id), got = {opened: after.opened, picked: after.picked, moved: after.item !== before.item, panned: after.camera !== before.camera};
          off = Object.keys(expected).filter(key => got[key] !== expected[key]).map(key => key + " is " + got[key]);
        } while (off.length && ++n < 12);
        if (off.length) wrong.push(name + (over ? " over an object, " : " alone, ") + what + ": " + off.join(", "));
        await page.keyboard.press("Escape"); await page.keyboard.press("Escape");
        await page.evaluate(n => { const h = WaffleNavHost; if (h.undoSteps().history.length > n) h.act("undo"); }, before.steps);
      };
      const clicks = !row.only;
      await attempt("a click", true, s => page.mouse.click(...s.at), {opened: false, picked: true, moved: false});
      await attempt("a double click", true, s => page.mouse.dblclick(...s.at), {opened: false});
      await attempt("a click with Shift", true, async s => { await page.keyboard.down("Shift"); await page.mouse.click(...s.at); await page.keyboard.up("Shift"); }, {opened: false, picked: true, moved: false});
      await attempt("a click on the selected object", true, async s => { await pick(s.id); await wait(page, 520); await page.mouse.click(...s.at); }, {opened: clicks, moved: false});
      await attempt("a drag of the selected object", true, async s => { await pick(s.id); await drag(s.at); }, {opened: false, moved: true});
      await attempt("a tap", true, s => tap(s.at), clicks ? {opened: true, moved: false} : {opened: false, picked: true});
      await attempt("a finger's drag of the selected object", true, async s => { await pick(s.id); await finger(s.at); }, {opened: false, moved: true});
      await attempt("a hold and drag", true, s => finger(s.at, 600), {opened: false, moved: true});
      if (clicks) await attempt("a click", false, s => page.mouse.click(...s.at), {opened: true});
      if (clicks) await attempt("a tap", false, s => tap(s.at), {opened: true});
      if (row.drags) await attempt("a drag", false, s => drag(s.at), {opened: true});
      if (row.drags) await attempt("a hold and drag", false, s => finger(s.at, 600), {opened: true});
      await attempt("a finger's drag", false, s => finger(s.at), {opened: false, panned: true});
      await attempt("a click with a tool armed", false, async s => {
        await page.evaluate(() => WaffleNavHost.setTool(WaffleNavHost.doc().kind === "pcb" ? "route" : "wire")); await page.mouse.click(...s.at);
      }, {opened: false});
      if (row.doc) await attempt("a click with a part in hand", false, async s => {
        await page.evaluate(() => { const h = WaffleNavHost, i = h.doc().items[0]; h.select([i.id], i.id); h.beginStickyMove(i, [i.x, i.y], {detach: true}); });
        await page.mouse.move(s.at[0] - 9, s.at[1] - 9); await page.mouse.move(...s.at); await page.mouse.click(...s.at);
      }, {opened: false, moved: true});
    }
    assert.deepEqual(wrong, []);
    for (const [name, row] of rows) for (const how of [" over an object", ...(row.doc ? [" alone"] : [])]) if (name !== "cross badge") assert.ok(tried.has(name + how), name + how + " was tried");
    assert.ok([...tried].some(t => /marker alone|insight alone/.test(t)), "a marker alone was tried");
    assert.deepEqual(errors, []);
    console.log("PASS overlay presses: " + [...tried].join(", "));
  } finally { await context.close(); }
};
