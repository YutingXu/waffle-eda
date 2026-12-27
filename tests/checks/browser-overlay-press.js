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
// Then what the editor's own press can take (UNDER) is tried under one comment pin, as the overlay must wait for exactly
// that to be selected: the first click takes it, the next opens the pin.
// Run: node tests/integration-browser.cjs --step browser-overlay-press
const assert = require("node:assert/strict");
const {open, markers, empty} = require("./browser-problem-hover.js");
const wait = (page, ms) => page.waitForTimeout(ms);

// at: whether the overlay lies at (x, y) of the pane, for the markers of the demo design. opened: what shows it answered.
const MARKERS = {
  "DRC marker": {kind: "drc", at: "WaffleDRCView.markerAt(pane, x, y)", opened: "!!WaffleDRCView.focused()"},
  "ERC marker": {kind: "erc", at: "WaffleSchMarkers.markerAt(pane, x, y)", opened: "!!WaffleSchMarkers.focused()"},
  "insight": {kind: "insight", at: "WaffleInsightsUI.markerAt(pane, x, y) && !WaffleDRCView.markerAt(pane, x, y)", opened: "!!WaffleInsightsUI.cardFor()"},
  "cross badge": {kind: "drc", at: "WaffleChecksCross.badgeAt(h, pane, x, y) && !WaffleDRCView.markerAt(pane, x, y) && !WaffleInsightsUI.markerAt(pane, x, y)", opened: 'h.doc().kind === "schematic"'},
};
// The others lie on a design of three small parts: p1 carries the overlay, p0 is the object under it.
const OPEN_THREAD = `!!document.querySelector('.rc-thread[aria-selected="true"]')?.checkVisibility()`;
const CARRIED = {
  "comment pin on a board": {doc: "pcb", opened: OPEN_THREAD, panel: "comments"},
  "comment pin on a sheet": {doc: "schematic", opened: OPEN_THREAD, panel: "comments"},
  "room tab": {doc: "pcb", drags: true, only: "drag", opened: "h.doc().rooms[0].points[0].join() !== '20,16'"},
  "group label": {doc: "pcb", drags: true, opened: "h.selection().join() === 'p1'"},
  "channel pill": {doc: "schematic", opened: `[...document.querySelectorAll(".ui-popover:not([hidden])")].some(n => /channel/i.test(n.textContent))`},
};
// What lies under the pin, by kind of document: the objects there, the text moved there, what is selected before, and
// what the first click takes (nothing: it opens the pin at once).
const UNDER = {
  pcb: {
    "a part": {items: ["part"], takes: "p0"}, "a track": {items: ["track"], takes: "t"}, "a via": {items: ["via"], takes: "v"},
    "a part's text over another part": {items: ["part"], text: {label: {kind: "reference"}}, takes: "p2"},
    "a part of a group": {items: ["part"], group: true, takes: "p0,p2"},
  },
  schematic: {
    "a part": {items: ["part"], takes: "p0"}, "a wire": {items: ["wire"], takes: "w"}, "a net label": {items: ["label"], takes: "l"},
    "a part's Designator over another part": {items: ["part"], text: {key: "ref"}, takes: "p2.ref"},
    "a part's Comment over another part": {items: ["part"], text: {key: "value"}, takes: "p2.value"},
    "a part under the end of the selected wire": {items: ["part", "wire end"], select: "w", takes: ""},
  },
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
// Puts one row of UNDER at a point of the drawing, with nothing but it and the pin's part.
const lay = (page, [cx, cy], row) => page.evaluate(async ({cx, cy, row}) => {
  const h = WaffleNavHost, d = h.doc(), v = h.view(), S = await WaffleLazy.need("WaffleSchFields"), c = h.canvas(), box = c.getBoundingClientRect();
  const [x, y] = v.screenToWorld([cx - box.left, cy - box.top]), [p0, p1] = d.items, far = 6 * (d.kind === "pcb" ? 2 : 2.54);
  const all = {part: () => ({...p0, x, y}), track: () => ({id: "t", kind: "track", layer: "Top", net: "", width: 2, points: [[x - far, y], [x + far, y]]}),
    via: () => ({id: "v", kind: "via", net: "", x, y, diameter: 3, drill: 1}), wire: () => ({id: "w", kind: "wire", points: [[x - far, y], [x + far, y]]}),
    "wire end": () => ({id: "w", kind: "wire", points: [[x - far, y], [x, y]]}), label: () => ({id: "l", kind: "label", text: "NET", net: "NET", x, y})};
  const other = {...p1, id: "p2", link: "p2", ...(row.text && {ref: "R9", value: "10k"}), x: x + far, y: y + far}, extra = row.text || row.group ? [other] : [];
  h.edit(() => { d.items = [...extra, ...row.items.map(kind => all[kind]()), p1]; if (row.group) for (const i of d.items) if (i !== p1) i.groupId = "g"; }, "Lay " + row.items);
  if (row.text) h.edit(() => { // by its middle, wherever its anchor is
    const s = S.session(d, h.defs(), {item: other, ...row.text}), at = (dx, dy) => s.move([x + dx, y + dy]);
    const hit = () => S.pick(v, d, h.defs(), [x, y], {selectable: () => true})?.item === other;
    for (let k = 0; k < 400; k++) { at(-(k % 20) * .2, (Math.floor(k / 20) - 10) * .2); if (hit()) return; }
    throw Error("the text does not lie there");
  }, "Move the text", [other]);
  h.select(row.select ? [row.select] : []); h.redraw();
  await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
}, {cx, cy, row});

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
      const away = await empty(page), nowhere = [away.x, away.y];
      await attempt("a press of the selected object whose release is lost, then a click elsewhere", true, async s => {
        const mouse = (type, [x, y], more) => cdp.send("Input.dispatchMouseEvent", {type, x, y, button: "left", ...more});
        await pick(s.id); await wait(page, 520);
        // (Without a pause the canvas has not got the pointer yet, and the page hears of no lost capture.)
        await Promise.all([mouse("mousePressed", s.at, {buttons: 1, clickCount: 1}), mouse("mouseMoved", [s.at[0] + 2, s.at[1] + 2], {button: "none", buttons: 0})]);
        await mouse("mousePressed", nowhere, {buttons: 1, clickCount: 1}); await mouse("mouseReleased", nowhere, {buttons: 0, clickCount: 1});
      }, {opened: false, moved: false});
      await attempt("a drag of the selected object", true, async s => { await pick(s.id); await drag(s.at); }, {opened: false, moved: true});
      await attempt("a tap", true, s => tap(s.at), clicks ? {opened: true, moved: false} : {opened: false, picked: true});
      await attempt("a finger's drag of the selected object", true, async s => { await pick(s.id); await finger(s.at); }, {opened: false, moved: true});
      await attempt("a hold and drag", true, s => finger(s.at, 600), {opened: false, moved: true});
      if (clicks) await attempt("a click", false, s => page.mouse.click(...s.at), {opened: true});
      if (clicks) await attempt("a tap", false, s => tap(s.at), {opened: true});
      // What it opens shows in a dock panel: another tab in front of that panel gives way.
      if (row.panel) for (const what of ["a click", "a click on what is open already"]) await attempt(what + " with another tab in front of its panel", false, async s => {
        if (what !== "a click") { await page.mouse.click(...s.at); await wait(page, 520); }
        assert.ok(await page.evaluate(() => { WaffleWorkbench.revealPanel("properties"); return !document.querySelector('[data-dock="comments"]').checkVisibility(); }), "another tab is in front");
        await page.mouse.click(...s.at);
      }, {opened: true});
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
    for (const [kind, name] of [["pcb", "comment pin on a board"], ["schematic", "comment pin on a sheet"]]) for (const [what, row] of Object.entries(UNDER[kind])) {
      await reset();
      // Text on a pad and parts on each other are findings: the marker of one may lie on the pin and open in its place.
      const opened = [CARRIED[name], MARKERS["DRC marker"], MARKERS["ERC marker"]].map(o => o.opened).join(" || ");
      const {at} = await carry(page, name, true), items = await page.evaluate(() => JSON.stringify(WaffleNavHost.doc().items));
      await lay(page, at, row);
      const state = () => page.evaluate(opened => {
        const h = WaffleNavHost, f = h.fieldFocus();
        return {opened: Function("h", "return " + opened)(h), taken: f?.mode === "selected" ? f.id + "." + f.key : h.selection().sort().join()};
      }, opened);
      await page.mouse.move(at[0] + 90, at[1] + 70); await page.mouse.move(...at);
      for (const [n, opens] of row.takes ? [[1, false], [2, true]] : [[1, true]]) {
        await page.mouse.click(...at); await wait(page, 650);
        const now = await state();
        if (now.opened !== opens || !opens && now.taken !== row.takes) wrong.push(name + ", " + what + " under it, click " + n + ": " + JSON.stringify(now));
      }
      await page.evaluate(items => { const h = WaffleNavHost, d = h.doc(); h.edit(() => { d.items = JSON.parse(items); }, "Put back"); }, items);
      tried.add(name + " over " + what);
    }
    assert.deepEqual(wrong, []);
    for (const [name, row] of rows) for (const how of [" over an object", ...(row.doc ? [" alone"] : [])]) if (name !== "cross badge") assert.ok(tried.has(name + how), name + how + " was tried");
    assert.ok([...tried].some(t => /marker alone|insight alone/.test(t)), "a marker alone was tried");
    assert.deepEqual(errors, []);
    console.log("PASS overlay presses: " + [...tried].join(", "));
  } finally { await context.close(); }
};
