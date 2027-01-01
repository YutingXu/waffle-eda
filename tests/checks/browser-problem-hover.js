"use strict";
// Problem hover card (app/shell/problems-diagnostics/problem-hover.js): resting the pointer on an ERC marker on a sheet, and on a
// DRC marker and a Design Insight on a board, shows a small card beside the marker that says what it is
// (title, one line, the objects; every problem of a stacked marker). It never covers the marker or its
// objects, never takes the focus, never shows during a drag or another tool, and closes on pointer
// leave, pan, zoom, Escape and a press elsewhere. On touch, a tap on a marker shows it.
// Run: node tests/integration-browser.cjs --step browser-problem-hover [--snapshot DIR]
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const editor = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;
const settled = page => page.waitForFunction(() => !globalThis.WaffleMotion?.active());
const screenshot = (page, shots, name) => shots && page.screenshot({path:path.join(shots, "problem-hover-" + name + ".png"), animations:"disabled"});

async function open(browser, {theme, touch}) {
  const context = await browser.newContext({viewport: {width: 1400, height: 900}, colorScheme: theme, hasTouch: !!touch});
  const page = await context.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  await page.goto(editor);
  await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
  await page.waitForFunction(() => globalThis.WaffleNavHost?.doc()?.items.length);
  // Real problems: three wires gone on the sheet (unconnected pins, floating labels) and a track
  // dropped across other nets on the board (clearance, short); Check Design reports both.
  await page.evaluate(async () => {
    const h = WaffleNavHost, p = h.project();
    await WaffleLazy.need(["WaffleChecks", "WaffleDRCView", "WaffleDRCMarkers", "WaffleInsightsUI"]);
    const sch = p.documents.find(d => d.kind === "schematic"), pcb = p.documents.find(d => d.kind === "pcb");
    h.selectDocument(sch.id);
    h.edit(() => { for (const w of sch.items.filter(i => i.kind === "wire").slice(0, 3)) sch.items.splice(sch.items.indexOf(w), 1); });
    h.selectDocument(pcb.id);
    const tracks = pcb.items.filter(i => i.kind === "track"), t = tracks[0], other = tracks.find(x => x.net !== t.net);
    h.edit(() => { const dx = other.points[0][0] - t.points[0][0], dy = other.points[0][1] - t.points[0][1] + .15; t.points = t.points.map(q => [q[0] + dx, q[1] + dy]); });
    await WaffleChecks.checkDesign(h, {});
  });
  await page.waitForFunction(() => {
    const p = WaffleNavHost.project(), sch = p.documents.find(d => d.kind === "schematic"), pcb = p.documents.find(d => d.kind === "pcb");
    return WaffleSchMarkers.list(sch.id).length && WaffleDRCView.violations(pcb.id).length && WaffleInsightsUI.current().length;
  }, null, {timeout: 15000});
  return {context, page, errors};
}

// Show a document fitted to its pane, then the screen points of markers of one kind with what the card should say.
async function markers(page, kind) {
  await page.evaluate(async kind => {
    const h = WaffleNavHost, d = h.project().documents.find(x => x.kind === (kind === "erc" ? "schematic" : "pcb"));
    if (h.doc() !== d) h.selectDocument(d.id);
    h.zoomTo(WaffleNavCommon.itemBox ? d.items.map(i => WaffleNavCommon.itemBox(d, h.defs(), i)).filter(Boolean).reduce(WaffleNavCommon.union) : null);
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  }, kind);
  await settled(page);
  return page.evaluate(kind => {
    const h = WaffleNavHost, d = h.doc(), pane = h.panes().find(p => p.active), rect = pane.canvas.getBoundingClientRect();
    const P = WaffleProblemMarks, r = P.size(P.scaleOf(pane.view), d.kind, "hint").r;
    const points = kind === "erc" ? WaffleSchMarkers.list(d.id).map(v => v.at[0].point)
      : kind === "drc" ? WaffleDRCView.violations(d.id).map(v => v.at || v.otherAt)
      : WaffleInsightsUI.current().map(x => WaffleInsightsUI._markAt(x, r));
    const out = [];
    for (const at of points) {
      if (!at) continue;
      const s = pane.view.worldToScreen(at), x = rect.left + s[0], y = rect.top + s[1];
      if (x < rect.left + 60 || y < rect.top + 60 || x > rect.right - 60 || y > rect.bottom - 60) continue;
      const hit = WaffleProblemHover._find(pane, x, y);
      if (!hit || hit.entries[0].kind !== {erc: "check", drc: "drc", insight: "insight"}[kind]) continue;
      if (out.some(o => Math.hypot(o.x - x, o.y - y) < 2)) continue;
      const c = pane.view.worldToScreen(hit.at);
      out.push({x: rect.left + c[0], y: rect.top + c[1], radius: hit.radius, count: hit.entries.length, titles: hit.entries.map(e => e.title),
        objects: [...new Set(hit.entries.flatMap(e => e.objects))], text: hit.entries[0].text,
        boxes: hit.boxes.map(b => [[b[0], b[1]], [b[2], b[3]]].map(q => { const z = pane.view.worldToScreen(q); return [rect.left + z[0], rect.top + z[1]]; }))});
    }
    return out;
  }, kind);
}
// An empty spot of the canvas: no marker and no object under it.
const empty = page => page.evaluate(() => {
  const h = WaffleNavHost, pane = h.panes().find(p => p.active), r = pane.canvas.getBoundingClientRect();
  for (let y = r.top + 40; y < r.bottom - 40; y += 23) for (let x = r.left + 40; x < r.right - 40; x += 31) {
    const hit = h.hit(pane.canvas, x, y);
    if (!hit?.item && !WaffleProblemHover._find(pane, x, y)) return {x, y};
  }
  throw Error("No empty spot on the canvas");
});
const card = page => page.evaluate(() => {
  const c = document.getElementById("waffle-problem-card");
  if (!c || c.hidden) return null;
  const r = c.getBoundingClientRect();
  return {left: r.left, top: r.top, right: r.right, bottom: r.bottom, title: c.querySelector(".ui-tooltip-head strong")?.textContent,
    meta: c.querySelector(".ui-tooltip-meta")?.textContent, dot: c.querySelector(".ui-tooltip-head .ui-dot")?.dataset.tone || "",
    rows: [...c.querySelectorAll(".ui-tooltip-list > li strong")].map(n => n.textContent), text: c.textContent,
    values: [...c.querySelectorAll(".ui-tooltip-value")].map(n => n.textContent),
    // Text the card cuts off: a value, title or detail wider or taller than its box, or past the card's edge.
    clipped: [...c.querySelectorAll(".ui-tooltip-list strong, .ui-tooltip-value, .ui-tooltip-list .ui-tooltip-detail")].filter(n => {
      const b = n.getBoundingClientRect();
      return n.scrollWidth > n.clientWidth + 1 || n.scrollHeight > n.clientHeight + 1 || b.right > r.right + .5 || b.bottom > r.bottom + .5;
    }).map(n => n.textContent),
    actions: [...c.querySelectorAll(".ui-tooltip-actions button")].map(b => b.textContent),
    caption: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--window-caption-height")) || 0,
    tooltip: (t => !!t && !t.hidden && t.textContent)(document.getElementById("waffle-tooltip")), active: document.activeElement?.id || document.activeElement?.tagName,
    preview: !!document.querySelector(".sheet-connection-card")};
});
const hidden = (page, why, timeout = 900) => page.locator("#waffle-problem-card").waitFor({state:"hidden", timeout})
  .catch(() => assert.fail("the problem card stays after " + why));
async function hover(page, m) {
  const away = await empty(page);
  await page.mouse.move(away.x, away.y);
  await hidden(page, "moving away");
  const before = await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName);
  await page.mouse.move(m.x + 1, m.y + 1, {steps: 4});
  await page.waitForTimeout(120);
  assert.equal(await card(page), null, "the card waits for the pointer to rest");
  await page.waitForFunction(() => { const c = document.getElementById("waffle-problem-card"); return c && !c.hidden; }, null, {timeout: 1500});
  return {...await card(page), before};
}
const meets = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
function placed(c, m, label) {
  const mark = {left: m.x - m.radius, top: m.y - m.radius, right: m.x + m.radius, bottom: m.y + m.radius};
  assert.ok(!meets(c, mark), label + ": the card covers its marker " + JSON.stringify({c, mark}));
  assert.ok(c.top >= c.caption, label + ": the card stays below the title bar");
  assert.ok(Math.hypot((c.left + c.right) / 2 - m.x, (c.top + c.bottom) / 2 - m.y) < 420, label + ": the card sits next to its marker");
  for (const [[ax, ay], [bx, by]] of m.boxes) {
    const o = {left: Math.min(ax, bx), top: Math.min(ay, by), right: Math.max(ax, bx), bottom: Math.max(ay, by)};
    if (o.right - o.left > 500 || o.bottom - o.top > 400) continue; // too large to keep clear of
    assert.ok(!meets(c, o), label + ": the card covers an object of the problem");
  }
}

async function desktop(browser, {theme, shots}) {
  const {context, page, errors} = await open(browser, {theme});
  try {
    // ---------------- a sheet: ERC
    const erc = await markers(page, "erc");
    assert.ok(erc.length, "ERC markers on screen");
    const m = erc.find(x => x.count === 1) || erc[0];
    let c = await hover(page, m);
    assert.equal(c.title, m.count > 1 ? m.count + " problems here" : m.titles[0]);
    assert.equal(c.dot, "warning", "the severity dot uses the warning tone");
    assert.match(c.meta, /Warning/);
    assert.ok(c.text.includes(m.text), "the card says what is wrong: " + m.text);
    for (const name of m.objects) assert.ok(c.text.includes(name), "the card names " + name);
    assert.ok(c.actions.includes("Show in messages"));
    assert.equal(c.tooltip, false, "no object hover card on top of it");
    assert.equal(c.preview, false, "no connection preview card on top of it");
    assert.equal(c.active, c.before, "the card takes no focus");
    placed(c, m, "ERC");
    await screenshot(page, shots, "erc-" + theme);
    // Leave.
    const away = await empty(page);
    await page.mouse.move(away.x, away.y, {steps: 3});
    await hidden(page, "the pointer left the marker");
    // Escape.
    c = await hover(page, m);
    await page.keyboard.press("Escape");
    await hidden(page, "Escape", 200);
    // Zoom (wheel).
    await hover(page, m);
    await page.mouse.wheel(0, -120);
    await hidden(page, "a zoom", 400);
    await settled(page);
    // Pan (the camera moves without the pointer).
    const n = (await markers(page, "erc")).find(x => x.titles[0] === m.titles[0] && x.count === m.count) || (await markers(page, "erc"))[0];
    await hover(page, n);
    await page.evaluate(() => { const p = WaffleNavHost.panes().find(q => q.active); p.view.pan(40, 25); WaffleNavHost.redraw(); });
    await hidden(page, "a pan", 400);
    // A press elsewhere.
    const o = (await markers(page, "erc"))[0];
    await hover(page, o);
    const spot = await empty(page);
    await page.mouse.click(spot.x, spot.y);
    await hidden(page, "a click elsewhere", 300);
    // Never during a drag (a rubber band crossing the marker) or with another tool.
    await page.mouse.move(spot.x, spot.y);
    await page.mouse.down();
    await page.mouse.move(o.x, o.y, {steps: 6});
    await page.waitForTimeout(700);
    assert.equal(await card(page), null, "no card during a drag");
    await page.mouse.up();
    await page.keyboard.press("Escape");
    await page.evaluate(() => WaffleNavHost.setTool("wire"));
    await page.mouse.move(spot.x, spot.y);
    await page.mouse.move(o.x, o.y, {steps: 3});
    await page.waitForTimeout(700);
    assert.equal(await card(page), null, "no card while placing a wire");
    await page.evaluate(() => WaffleNavHost.setTool("select"));

    // ---------------- a board: DRC (a stacked marker when there is one) and a Design Insight
    const drc = await markers(page, "drc");
    assert.ok(drc.length, "DRC markers on screen");
    const stack = drc.find(x => x.count > 1), d = stack || drc[0];
    c = await hover(page, d);
    if (stack) {
      assert.equal(c.title, stack.count + " problems here");
      assert.deepEqual(c.rows, stack.titles.slice(0, 6), "a stacked marker lists every problem in it");
      assert.ok(c.values.some(v => /required/.test(v)), "the stacked rows carry the measured and required values");
      assert.deepEqual(c.clipped, [], "no value, title or net name in the stacked list is cut off");
    } else assert.equal(c.title, d.titles[0]);
    assert.equal(c.dot, "danger");
    for (const name of d.objects.slice(0, 6)) assert.ok(c.text.includes(name), "the card names " + name);
    assert.equal(c.active, c.before, "the card takes no focus");
    placed(c, d, "DRC");
    await screenshot(page, shots, "drc-" + theme);
    // Updating check findings under a still pointer refreshes the open card in place and hides it if cleared.
    const refreshed = await page.evaluate(async ({x, y}) => {
      const h = WaffleNavHost, doc = h.doc(), pane = h.panes().find(p => p.active);
      const grp = WaffleDRCView.groupAt(pane, x, y);
      const target = grp.members[0], hadRule = Object.hasOwn(target, "ruleName"), oldRule = target.ruleName;
      target.ruleName = "Still-pointer rule";
      WaffleChecks.publish(doc.id, "hover-refresh-test", [], v => v);
      await Promise.resolve();
      const afterText = document.getElementById("waffle-problem-card")?.textContent || "";
      if (hadRule) target.ruleName = oldRule; else delete target.ruleName;
      WaffleChecks.clear(doc.id, "hover-refresh-test");
      await Promise.resolve();
      const restoredText = document.getElementById("waffle-problem-card")?.textContent || "";
      return {afterText, restoredText};
    }, d);
    assert.ok(refreshed.afterText.includes("Still-pointer rule"), "open problem card updates wording under a still pointer");
    assert.ok(!refreshed.restoredText.includes("Still-pointer rule"), "open problem card refreshes back after check store update");
    const markerTitle = await page.evaluate(({x, y}) => {
      const h = WaffleNavHost, pane = h.panes().find(p => p.active);
      const {v} = WaffleDRCView.groupAt(pane, x, y);
      return "DRC · " + (v.ruleName || WaffleRules.types[v.type]?.title || v.type);
    }, d);
    await page.mouse.click(d.x, d.y, {button:"right"});
    const menu = page.getByRole("menu", {name:markerTitle, exact:true});
    await menu.getByRole("menuitem", {name:"Explain", exact:true}).waitFor();
    await page.keyboard.press("Escape");
    await menu.waitFor({state:"hidden"});
    await hover(page, d);
    await page.mouse.wheel(0, 120);
    await hidden(page, "a zoom on the board", 400);
    await settled(page);
    const single = (await markers(page, "drc")).find(x => x.count === 1);
    if (single) {
      c = await hover(page, single);
      assert.equal(c.title, single.titles[0]);
      assert.match(c.text, /Measured|required|Short|short/i, "the DRC card says what was measured");
      placed(c, single, "DRC single");
      await page.keyboard.press("Escape");
      await hidden(page, "Escape on the board", 200);
    }
    const ins = await markers(page, "insight");
    assert.ok(ins.length, "Insight markers on screen");
    c = await hover(page, ins[0]);
    assert.equal(c.title, ins[0].titles[0]);
    assert.equal(c.dot, "insight");
    assert.match(c.meta, /^Hint$/);
    placed(c, ins[0], "Insight");
    await screenshot(page, shots, "insight-" + theme);
    const away2 = await empty(page);
    await page.mouse.move(away2.x, away2.y, {steps: 3});
    await hidden(page, "leaving the Insight");

    // One setting takes the problems off sheets and boards, and brings them back.
    const shown = async () => [(await markers(page, "erc")).length, (await markers(page, "drc")).length].map(Boolean), drawn = () => page.evaluate(() => WaffleNavHost.project().documents
      .some(d => WaffleSchMarkers.render(d)));
    await page.evaluate(() => WaffleNavHost.act("drc-markers"));
    assert.deepEqual([await shown(), await drawn()], [[false, false], false]);
    await page.evaluate(() => WaffleNavHost.act("drc-markers"));
    assert.deepEqual([await shown(), await drawn()], [[true, true], true]);

    // A projected ERC badge owns the press where no DRC marker is.
    const cross = await page.evaluate(async () => {
      const h = WaffleNavHost, d = h.doc(), pane = h.panes().find(p => p.active);
      // A previously used inspector opens in the pointerdown turn.
      await WaffleLazy.need("WaffleDRCInspector");
      WaffleMessages.close();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      const rect = pane.canvas.getBoundingClientRect(), P = WaffleProblemMarks;
      for (const b of WaffleChecksCross.projected(h, d)) {
        const {at} = P.badgeDetail(b.at, P.scaleOf(pane.view), "pcb");
        const [sx, sy] = pane.view.worldToScreen(at), x = sx + rect.left, y = sy + rect.top;
        if (document.elementFromPoint(x, y) !== pane.canvas || WaffleDRCView.markerAt(pane, x, y)) continue;
        const v = WaffleChecksCross.badgeAt(h, pane, x, y)?.problems[0];
        const id = v?.objects[0]?.id;
        if (id && v.source === "erc" && h.docById(v.doc)?.kind === "schematic") return {x, y, id, doc:v.doc, key:v.key};
      }
    });
    assert.ok(cross, "a compiled schematic issue is pickable from the board");
    assert.equal(await page.evaluate(({x, y}) => {
      const h = WaffleNavHost, toggle = () => h.act("drc-markers");
      toggle();
      try { return WaffleChecksCross.badgeAt(h, h.panes().find(p => p.active), x, y); } finally { toggle(); }
    }, cross), null, "nor is it while the markers are hidden");
    await page.mouse.click(cross.x, cross.y);
    await page.waitForFunction(doc => WaffleNavHost.currentId() === doc, cross.doc);
    assert.deepEqual(await page.evaluate(() => WaffleNavHost.selection()), [cross.id]);
    await page.locator(".drc-insp").waitFor({state:"visible", timeout:1800}).catch(() => {
      assert.fail("the cross-probe keeps the destination problem inspector open");
    });
    assert.deepEqual(await page.evaluate(() => [WaffleDRCInspector.current()?.key, WaffleSchMarkers.focused()?.key]), [cross.key, cross.key]);
    const blank = await empty(page);
    await page.mouse.click(blank.x, blank.y);
    assert.equal(await page.evaluate(() => WaffleDRCInspector.isOpen()), false, "a blank canvas press still dismisses the inspector");

    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}

// The click that places a held move lands on whatever is under the pointer: a marker, a pin, a tab or a handle there
// takes a click of its own only while nothing is held.
async function heldDrop(browser) {
  const {context, page, errors} = await open(browser, {theme: "light"});
  try {
    await page.evaluate(async () => {
      const h = WaffleNavHost, sch = h.project().documents.find(d => d.kind === "schematic"), pcb = h.doc();
      await WaffleLazy.need(["WafflePCBEdit", "WafflePCBDrawUI", "WaffleRooms", "WaffleReviewComments", "WaffleReviewCommentsUI"].filter(n => WaffleLazy.modules().includes(n)));
      const [x0, y0, x1, y1] = Waffle.bounds(pcb.outline);
      h.edit(() => {
        pcb.items.push({id: "held", kind: "graphic", closed: true, fill: true, width: 0, layer: "Top mask", points: [[x0 + 1, y0 + 1], [x0 + 3, y0 + 1], [x0 + 3, y0 + 3], [x0 + 1, y0 + 3]]});
        sch.items.push({id: "held-label", kind: "label", x: 0, y: 0, text: "HELD"});
        WaffleRooms.add(pcb, {points: [[x0 + 5, y0 + 5], [x1 - 5, y0 + 5], [x1 - 5, y1 - 5], [x0 + 5, y1 - 5]], name: "Power"});
        WaffleReviewComments.add(h.project(), {doc: pcb.id, anchor: {kind: "point", at: [(x0 + x1) / 2, (y0 + y1) / 2]}, text: "Here"});
      });
    });
    const HITS = {
      "a DRC marker": ["pcb", "WaffleDRCView.markerAt(pane, x, y)"], "an insight": ["pcb", "WaffleInsightsUI.markerAt(pane, x, y)"], "a projected badge": ["pcb", "!WaffleDRCView.markerAt(pane, x, y) && WaffleChecksCross.badgeAt(h, pane, x, y)"],
      "a comment pin": ["pcb", "WaffleReviewCommentsUI.pinAt(pane, x, y)"], "a room's tab": ["pcb", ""], "a corner of what is held": ["pcb", ""], "an ERC marker": ["schematic", "WaffleSchMarkers.markerAt(pane, x, y)"]
    };
    const stuck = [], lost = [];
    // Where name lies on the canvas, with the object of this check selected, and carried as a move that a click places.
    const spotOf = async (name, carried) => {
      const [kind, hit] = HITS[name];
      await markers(page, kind === "pcb" ? "drc" : "erc");
      const spot = await page.evaluate(async ({name, kind, hit, carried}) => {
        const h = WaffleNavHost, d = h.doc(), pane = h.panes().find(p => p.active), box = pane.canvas.getBoundingClientRect(), id = kind === "pcb" ? "held" : "held-label", item = d.items.find(i => i.id === id);
        h.select([id], id);
        if (carried) h.beginStickyMove(item, item.points?.[0] || [item.x, item.y], {detach: true});
        await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
        const at = p => { const s = pane.view.worldToScreen(p); return [box.left + s[0], box.top + s[1]]; };
        if (/corner/.test(name)) return at([item.points[0][0] + 4, item.points[0][1] + 4]);
        if (/tab/.test(name)) { const b = WaffleRooms.bbox(d.rooms[0].points), [x, y] = at([b[0], b[1]]); return [x + 12, y - 8]; }
        const under = Function("h", "pane", "x", "y", "return " + hit);
        for (let y = box.top + 40; y < box.bottom - 40; y += 4) for (let x = box.left + 40; x < box.right - 40; x += 4) if (document.elementFromPoint(x, y) === pane.canvas && under(h, pane, x, y)) return [x, y];
        return null;
      }, {name, kind, hit, carried});
      assert.ok(spot, name + " is on the canvas");
      return spot;
    };
    for (const name of Object.keys(HITS)) {
      const spot = await spotOf(name, true);
      await page.mouse.move(spot[0] - 9, spot[1] - 9); await page.mouse.move(...spot);
      const steps = await page.evaluate(() => WaffleNavHost.undoSteps().history.length);
      await page.mouse.click(...spot);
      const [held, now] = await page.evaluate(() => [!!WaffleNavHost.drag(), WaffleNavHost.undoSteps().history.length]);
      if (held || now !== steps + 1) stuck.push(name);
      await page.keyboard.press("Escape"); await page.keyboard.press("Escape"); if (now > steps) await page.evaluate(() => { WaffleNavHost.act("undo"); });
    }
    assert.deepEqual(stuck, [], "one click drops what is held on each of them");
    // With the corner of the selected outline there, a press takes hold of the corner.
    for (const name of ["a DRC marker", "an insight", "a projected badge", "a comment pin"]) {
      const spot = await spotOf(name, false), corner = () => page.evaluate(() => WaffleNavHost.project().documents.flatMap(d => d.items).find(i => i.id === "held").points[0].join());
      await page.evaluate(([x, y]) => {
        const h = WaffleNavHost, i = h.doc().items.find(i => i.id === "held"), b = h.canvas().getBoundingClientRect(), p = h.view().screenToWorld([x - b.left, y - b.top]);
        h.edit(() => { i.points = [p, [p[0] + 2, p[1]], [p[0] + 2, p[1] + 2], [p[0], p[1] + 2]]; }, undefined, [i]); h.select(["held"], "held"); h.redraw();
      }, spot);
      const was = await corner();
      await page.mouse.move(...spot); await page.mouse.down(); await page.mouse.move(spot[0] - 40, spot[1] - 30, {steps: 3}); await page.mouse.up();
      if (await corner() === was) lost.push(name);
      await page.evaluate(() => WaffleNavHost.selectDocument(WaffleNavHost.project().documents.find(d => d.kind === "pcb").id));
    }
    assert.deepEqual(lost, [], "a handle under each of them gets the press");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}

// A marker on a part, track or symbol: the first click selects that object, a click on it while selected opens the marker,
// and a drag from there moves it. Where nothing can be selected the first click opens the marker.
async function underMarker(browser) {
  const {context, page, errors} = await open(browser, {theme: "light"});
  try {
    const OPENED = {drc: "WaffleDRCView.focused()", erc: "WaffleSchMarkers.focused()", insight: "WaffleInsightsUI.cardFor()", badge: 'WaffleNavHost.doc().kind === "schematic"'};
    const AT = {drc: "WaffleDRCView.markerAt(pane, x, y)", erc: "WaffleSchMarkers.markerAt(pane, x, y)", insight: "WaffleInsightsUI.markerAt(pane, x, y) && !WaffleDRCView.markerAt(pane, x, y)",
      badge: "WaffleChecksCross.badgeAt(WaffleNavHost, pane, x, y) && !WaffleDRCView.markerAt(pane, x, y) && !WaffleInsightsUI.markerAt(pane, x, y)"};
    const wrong = [], seen = [];
    const reset = () => page.evaluate(async () => {
      WaffleNavHost.select([]); WaffleDRCView.focus(null); WaffleSchMarkers.focus(null); globalThis.WaffleDRCInspector?.close?.();
      if (WaffleInsightsUI.cardFor()) document.querySelector(".insight-card .ui-close").click();
      await new Promise(r => setTimeout(r, 550));
    });
    const now = open => page.evaluate(open => ({ids: WaffleNavHost.selection(), open: !!Function("return " + open)()}), open);
    const click = async at => { await page.mouse.click(...at); await page.waitForTimeout(80); };
    for (const [kind, open] of Object.entries(OPENED)) for (const object of [true, false]) {
      await markers(page, kind === "badge" ? "drc" : kind);
      const spot = await page.evaluate(({at, object}) => {
        const h = WaffleNavHost, pane = h.panes().find(p => p.active), box = pane.canvas.getBoundingClientRect(), marked = Function("pane", "x", "y", "return " + at);
        for (let y = box.top + 40; y < box.bottom - 40; y += 2) for (let x = box.left + 40; x < box.right - 40; x += 2) {
          if (document.elementFromPoint(x, y) !== pane.canvas || !marked(pane, x, y)) continue;
          const i = h.hit(pane.canvas, x, y, true)[0], area = i && (i.kind === "polygon" || i.closed || i.fill || WaffleSchObjects.isFrame(i));
          if (object ? i && !area && h.picked(i).length : !i || area) return {at: [x, y], id: i?.id};
        }
        return null;
      }, {at: AT[kind], object});
      if (!spot) continue;
      seen.push(kind + (object ? " on an object" : " alone"));
      await reset(); await page.mouse.move(...spot.at); await click(spot.at);
      const first = await now(open);
      if (!object) { if (!first.open || kind !== "badge" && first.ids.length) wrong.push(kind + ": one click on a marker alone opens it"); continue; }
      if (first.open || !first.ids.includes(spot.id)) wrong.push(kind + ": the first click selects the object, got " + JSON.stringify(first));
      await page.waitForTimeout(550); await click(spot.at);
      if (!(await now(open)).open) wrong.push(kind + ": a click on the selected object opens the marker");
      if (kind !== "drc") continue;
      await reset(); await click(spot.at); await page.waitForTimeout(550);
      const steps = await page.evaluate(() => WaffleNavHost.undoSteps().history.length);
      await page.mouse.down(); await page.mouse.move(spot.at[0] + 20, spot.at[1] + 20, {steps: 4}); await page.mouse.up(); await page.waitForTimeout(80);
      const moved = await page.evaluate(() => WaffleNavHost.undoSteps().history.length) > steps;
      if (moved) { await page.evaluate(() => { WaffleNavHost.act("undo"); }); }
      if (!moved || (await now(open)).open) wrong.push("a drag from a marker moves the selected object and opens nothing");
      // Dragged away and back, or ended with Escape, the press is no click either.
      for (const end of [() => page.mouse.move(...spot.at, {steps: 3}), () => page.keyboard.press("Escape")]) {
        await reset(); await click(spot.at); await page.waitForTimeout(550);
        await page.mouse.down(); await page.mouse.move(spot.at[0] + 20, spot.at[1] + 20, {steps: 4}); await end(); await page.mouse.up(); await page.waitForTimeout(80);
        if ((await now(open)).open) wrong.push("a press that moved opens nothing");
      }
    }
    assert.deepEqual(wrong, []);
    for (const need of ["drc on an object", "erc on an object", "insight on an object"]) assert.ok(seen.includes(need), need + " was tried: " + seen);
    assert.ok(seen.some(x => /alone/.test(x)), "a marker alone was tried");
    assert.deepEqual(errors, []);
    return seen;
  } finally { await context.close(); }
}

async function touch(browser, {shots}) {
  const {context, page, errors} = await open(browser, {theme: "light", touch: true});
  try {
    const erc = await markers(page, "erc");
    const m = erc.find(x => x.count === 1) || erc[0];
    await page.touchscreen.tap(m.x, m.y);
    await page.waitForFunction(() => { const c = document.getElementById("waffle-problem-card"); return c && !c.hidden; }, null, {timeout: 1500});
    const c = await card(page);
    assert.equal(c.title, m.count > 1 ? m.count + " problems here" : m.titles[0]);
    placed(c, m, "touch ERC");
    await screenshot(page, shots, "erc-touch");
    const spot = await empty(page);
    await page.touchscreen.tap(spot.x, spot.y);
    await hidden(page, "a tap elsewhere", 400);
    const drc = await markers(page, "drc");
    await page.touchscreen.tap(drc[0].x, drc[0].y);
    await page.waitForFunction(() => { const c = document.getElementById("waffle-problem-card"); return c && !c.hidden; }, null, {timeout: 1500});
    placed(await card(page), drc[0], "touch DRC");
    await screenshot(page, shots, "drc-touch");
    await page.evaluate(() => { const p = WaffleNavHost.panes().find(q => q.active); p.view.pan(30, 0); WaffleNavHost.redraw(); });
    await hidden(page, "a pan on touch", 400);
    const secondary = await page.evaluate(async () => {
      const h = WaffleNavHost, d = h.doc();
      await h.openSplit("right", d.id, {focus: false});
      const pane = h.panes().find(p => !p.active);
      const marker = WaffleDRCView.violations(d.id).find(v => v.type === "clearance" && v.at);
      if (!marker) throw Error("Expected a clearance marker for the split touch fixture");
      pane.view.restoreCamera({cx: marker.at[0], cy: marker.at[1], scale: 22, referenceScale: 22});
      h.repaintPane(pane);
      const rect = pane.canvas.getBoundingClientRect(), [sx, sy] = pane.view.worldToScreen(marker.at);
      const x = rect.left + sx, y = rect.top + sy;
      if (document.elementFromPoint(x, y) !== pane.canvas || !WaffleProblemHover._find(pane, x, y)) {
        throw Error("Expected the clearance marker in the secondary pane");
      }
      return {x, y, published: !!WaffleDRCView.groupAt};
    });
    await page.touchscreen.tap(secondary.x, secondary.y);
    await page.locator("#waffle-problem-card").waitFor({state: "visible", timeout: 1500});
    if (secondary.published) {
      assert.equal(await page.evaluate(({x, y}) => document.elementFromPoint(x, y) === WaffleNavHost.canvas(), secondary), true,
        "a secondary pane touch activates that pane and still opens its problem card");
    }
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
}

module.exports = async function problemHover(browser, {screenshotDir} = {}) {
  for (const theme of ["light", "dark"]) await desktop(browser, {theme, shots: screenshotDir});
  await touch(browser, {shots: screenshotDir});
  await heldDrop(browser);
  console.log("markers tried: " + (await underMarker(browser)).join(", "));
  console.log("PASS problem hover card: ERC, DRC and Insight markers in light, dark and touch; placement, focus and dismissal; a held move drops on any marker, pin, tab or handle, and a handle under one gets the press");
};
Object.assign(module.exports, {open, markers, empty}); // the design with every kind of marker, for browser-overlay-press.js
