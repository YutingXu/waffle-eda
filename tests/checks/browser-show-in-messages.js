"use strict";
// Show in messages (problem hover card, the DRC marker's context menu, WaffleMessages.reveal) reveals the
// exact message: the Messages tab in front of its dock, on the right view (Problems or Log), with a chip,
// class toggle or filter text that hid it cleared and said so, scrolled into view, selected with the
// panel's selection style and holding the keyboard focus, which the arrow keys then move row by row.
// Synthetic demo-project problems only. Run: node tests/integration-browser.cjs --step browser-show-in-messages
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");
const editor = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;

async function open(browser, {copies = 0, ...options} = {}) {
  const context = await browser.newContext({viewport: {width: 1400, height: 900}, ...options});
  const page = await context.newPage(), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  await page.goto(editor);
  await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
  await page.waitForFunction(() => globalThis.WaffleNavHost?.doc()?.items.length);
  // Real problems on the demo board: a track dropped across another net (clearance, short), copied `copies` times
  // and left to the live checks (Check Design opens Messages).
  await page.evaluate(async copies => {
    const h = WaffleNavHost, p = h.project();
    await WaffleLazy.need(["WaffleChecks", "WaffleDRCView", "WaffleDRCMarkers", "WaffleMessages"]);
    const pcb = p.documents.find(d => d.kind === "pcb");
    h.selectDocument(pcb.id);
    const tracks = pcb.items.filter(i => i.kind === "track"), t = tracks[0], other = tracks.find(x => x.net !== t.net);
    h.edit(() => { const dx = other.points[0][0] - t.points[0][0], dy = other.points[0][1] - t.points[0][1] + .15; t.points = t.points.map(q => [q[0] + dx, q[1] + dy]);
      for (let n = 1; n <= copies; n++) pcb.items.push({...structuredClone(t), id: Waffle.id(), points: t.points.map(q => [q[0] + n * .02, q[1]])}); });
    if (!copies) await WaffleChecks.checkDesign(h, {});
  }, copies);
  await page.waitForFunction(() => WaffleDRCView.violations(WaffleNavHost.doc().id).length, null, {timeout: 15000});
  return {context, page, errors};
}

// A DRC marker on screen (fitted board), the first or the last of them, and the violation the hover card names for it.
async function marker(page, last = false) {
  await page.evaluate(async () => {
    const h = WaffleNavHost, d = h.doc();
    h.zoomTo(d.items.map(i => WaffleNavCommon.itemBox(d, h.defs(), i)).filter(Boolean).reduce(WaffleNavCommon.union));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  await page.waitForFunction(() => !globalThis.WaffleMotion?.active());
  const m = await page.evaluate(last => {
    const h = WaffleNavHost, d = h.doc(), pane = h.panes().find(p => p.active), rect = pane.canvas.getBoundingClientRect();
    const violations = [...WaffleDRCView.violations(d.id)];
    for (const v of last ? violations.reverse() : violations) {
      const at = v.at || v.otherAt; if (!at) continue;
      const s = pane.view.worldToScreen(at), x = rect.left + s[0], y = rect.top + s[1];
      if (x < rect.left + 60 || y < rect.top + 60 || x > rect.right - 60 || y > rect.bottom - 60) continue;
      const hit = WaffleProblemHover._find(pane, x, y);
      if (hit?.entries[0].kind !== "drc") continue;
      const c = pane.view.worldToScreen(hit.at);
      globalThis.__wanted = hit.entries[0].raw;
      return {x: rect.left + c[0], y: rect.top + c[1]};
    }
    return null;
  }, last);
  assert.ok(m, "a DRC marker on screen");
  return m;
}

// What Messages shows: the selected row, whether it is the wanted problem, in view and focused.
const shown = page => page.evaluate(() => {
  // The row's face: the table layout paints its cells, the narrow list layout the row itself.
  const fill = tr => {if (!tr) return ""; const c = [tr, tr.querySelector("td")].map(n => getComputedStyle(n).backgroundColor).find(x => x !== "rgba(0, 0, 0, 0)"); return c || "none";};
  const panel = document.querySelector(".msg-panel"), grid = panel?.querySelector(".msg-grid");
  const selected = [...(panel?.querySelectorAll("tbody tr[aria-selected=true]") || [])];
  const tr = selected[0], g = grid?.getBoundingClientRect(), head = grid?.querySelector("thead")?.getBoundingClientRect();
  const r = tr?.getBoundingClientRect(), top = Math.max(g?.top ?? 0, head && head.height ? head.bottom : 0);
  const no = tr ? Number(tr.dataset.no) : null, row = WaffleMessages.view() === "problems" ? WaffleMessages.problems().find(m => m.no === no) : WaffleMessages.messages().find(m => m.no === no);
  const wanted = globalThis.__wanted;
  return {visible: !!panel && !panel.hidden && panel.getClientRects().length > 0 && grid.clientHeight > 0, view: WaffleMessages.view(),
    tab: panel?.querySelector(".msg-tab[aria-selected=true]")?.textContent, count: selected.length, text: tr?.textContent || "",
    isWanted: !!row && !!wanted && (row.drc === wanted || row.problem === wanted || row.problem?.raw === wanted || row.text === wanted),
    // (A list scrolls by whole pixels, and its rows and its box have parts of one: at its end up to 1 px is cut.)
    inView: !!r && r.top >= top - .5 && r.bottom <= g.bottom + 1 && r.height > 0,
    focused: !!tr && document.activeElement === tr, selectionFill: tr ? fill(tr) : "", restFill: fill(panel.querySelector("tbody tr[data-no]:not([aria-selected=true])")),
    query: panel?.querySelector("input[type=search]")?.value, status: document.getElementById("status")?.textContent || ""};
});
function revealed(s, label) {
  assert.ok(s.visible, label + ": the Messages panel shows");
  assert.equal(s.count, 1, label + ": one row is selected");
  assert.ok(s.isWanted, label + ": the selected row is the chosen message (" + s.text + ")");
  assert.ok(s.inView, label + ": the selected row is scrolled into view");
  assert.ok(s.focused, label + ": the keyboard focus is on the selected row");
  assert.notEqual(s.selectionFill, s.restFill, label + ": the row has the panel's selection style ");
}

// In the table at the bottom of the window every Fix button is whole and takes a press on all of its height, and the
// rows are as tall as the pointer needs.
async function fixesInTable(page, least, label) {
  await page.evaluate(async () => {
    await WaffleLazy.need("WaffleDRCFixesUI");
    WaffleMessages.open(WaffleNavHost.messageContext(), {view: "problems", domain: null, fab: false, waived: false});
    WaffleDock.moveTo("messages", {area: "bottom", mode: "end"});
  });
  await page.waitForFunction(() => document.querySelector("#dock-bottom .msg-panel:not(.msg-list) .drc-fix-row") && !globalThis.WaffleMotion?.active());
  const rows = await page.evaluate(() => [...document.querySelectorAll(".msg-panel tr[data-no]")].map(tr => {
    const b = tr.querySelector(".drc-fix-row"), row = tr.getBoundingClientRect().height;
    if (!b) return {row, whole: true};
    b.scrollIntoView({block: "nearest"});
    const r = b.getBoundingClientRect(), at = y => document.elementFromPoint(r.x + r.width / 2, y) === b;
    return {row, fix: r.height, whole: at(r.top + .5) && at(r.top + r.height / 2) && at(r.bottom - .5)};
  }));
  assert.ok(rows.some(r => r.fix), label + ": the table has a Fix button");
  assert.deepEqual(rows.filter(r => !r.whole || r.row < least), [], label + ": no Fix button is cut by its row, and no row is lower than " + least + " px");
}

// The first opening of Messages in the window, by a marker's card, with a list much longer than the panel: the panel
// moves into the dock and becomes a two-line list, and the chosen row still ends in view with the focus.
async function firstOpening(page) {
  const m = await marker(page, true);
  const before = await page.evaluate(() => ({built: !!document.querySelector(".msg-panel"), at: WaffleMessages.problems().findIndex(p => p.problem?.raw === globalThis.__wanted || p.drc === globalThis.__wanted), count: WaffleMessages.problems().length}));
  assert.ok(!before.built && before.at > 30, "Messages is not opened yet, and the row is far down: " + JSON.stringify(before));
  await page.mouse.move(m.x + 1, m.y + 1, {steps: 4});
  await page.locator("#waffle-problem-card .ui-tooltip-actions button", {hasText: "Show in messages"}).click();
  await page.waitForFunction(() => document.querySelector(".msg-panel.msg-list")?.closest(".dock-group, [data-dock-panel]") && !globalThis.WaffleMotion?.active());
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  revealed(await shown(page), "the first opening, row " + before.at + " of " + before.count);
}

// In a narrow dock a message takes as many lines as it needs, and one more beside its Fix button, so the rows have several
// heights: Show in Messages, the arrow keys and a check's new list still end with the whole chosen row in view.
async function narrowDocks(page) {
  await page.evaluate(() => WaffleLazy.need("WaffleDRCFixesUI"));
  const settled = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => setTimeout(resolve)))));
  for (const [area, width] of [["left", 223], ["right", 260]]) {
    await page.evaluate(([area, width]) => {
      const layout = WaffleDock.current(); layout.sizes[area] = width; WaffleDock.apply(layout, {quiet: true});
      WaffleMessages.open(WaffleNavHost.messageContext(), {view: "problems"});
      WaffleDock.moveTo("messages", {area, mode: "end"});
    }, [area, width]);
    await page.waitForFunction(width => document.querySelector(".msg-panel.msg-list .drc-fix-row") && Math.abs(document.querySelector(".msg-panel").offsetWidth - width) < 2 && !globalThis.WaffleMotion?.active(), width);
    await settled();
    const seen = {rows: await page.evaluate(() => WaffleMessages.problems().filter(m => m.drc).length), heights: new Set()}, out = [];
    assert.ok(seen.rows > 60, "a long list");
    const check = async label => {
      const s = await shown(page);
      if (!s.inView || !s.focused || s.count !== 1) out.push(label + (s.inView ? ": focus" : ": out of view"));
      return s;
    };
    for (const at of [0, 7, 23, 40, 58, seen.rows - 1, 31, 2]) {
      await page.evaluate(at => { const m = WaffleMessages.problems().filter(m => m.drc)[at]; globalThis.__wanted = m.drc; WaffleMessages.revealProblem(m.drc); }, at);
      await settled();
      assert.ok((await check("row " + at)).isWanted, area + ": row " + at + " is the chosen message");
      for (const height of await page.evaluate(() => [...document.querySelectorAll(".msg-panel tr[data-no]")].map(tr => Math.round(tr.getBoundingClientRect().height)))) seen.heights.add(height);
    }
    for (const [key, times] of [["ArrowDown", 30], ["ArrowUp", 30], ["PageDown", 4], ["PageUp", 3], ["End", 1], ["ArrowUp", 12], ["Home", 1]])
      for (let n = 1; n <= times; n++) { await page.keyboard.press(key); await settled(); await check(key + " " + n); }
    await page.evaluate(() => WaffleMessages.revealProblem(WaffleMessages.problems().filter(m => m.drc)[45].drc));
    await settled();
    await page.evaluate(() => WaffleMessages.update("Synthetic", []));
    await settled(); await check("the list drawn again");
    assert.ok(seen.heights.size > 1, area + ": the rows have several heights: " + [...seen.heights]);
    assert.deepEqual(out, [], "the " + area + " dock at " + width + " px: the chosen row stays in view, with the focus");
  }
}

// A long list scrolled to its end that gets short, by the filter or by another tab, shows the rows it has left.
async function shorterLists(page) {
  await page.evaluate(() => {
    WaffleMessages.show(WaffleNavHost.messageContext(), {title: "Import", group: "Import", focus: false, messages: [1, 2, 3].map(n => ({class: "Info", source: "Import", text: "Import note " + n}))});
    WaffleMessages.setView("problems");
  });
  const search = page.locator(".msg-panel input[type=search]");
  // How many rows the list has, how many of them stand in the panel, and whether it is scrolled to its end.
  const list = () => page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const grid = document.querySelector(".msg-grid"), g = grid.getBoundingClientRect();
    const boxes = [...grid.querySelectorAll("tr[data-no]")].map(tr => tr.getBoundingClientRect());
    return {rows: WaffleMessages.shownRows().length, inView: boxes.filter(r => r.bottom > g.top && r.top < g.bottom).length, atEnd: grid.scrollTop + grid.clientHeight >= grid.scrollHeight - 2};
  });
  const toEnd = async () => {
    await page.locator(".msg-grid").hover();
    for (let n = 0; n < 40 && !(await list()).atEnd; n++) await page.mouse.wheel(0, 3000);
    const end = await list();
    assert.ok(end.atEnd && end.rows > 60 && end.inView, "a long list, at its end: " + JSON.stringify(end));
  };
  await toEnd();
  await search.fill("short");
  const few = await list();
  assert.ok(few.rows > 0 && few.rows < 10 && few.inView, "the filter leaves a few rows, and they show: " + JSON.stringify(few));
  await search.fill("");
  await toEnd();
  await page.locator(".msg-tab", {hasText: "Log"}).click();
  const log = await list();
  assert.ok(log.rows === 3 && log.inView === 3, "the Log tab shows its three rows: " + JSON.stringify(log));
}

module.exports = async function showInMessages(browser) {
  const first = await open(browser, {copies: 60});
  try {
    await firstOpening(first.page);
    await narrowDocks(first.page);
    await shorterLists(first.page);
    assert.deepEqual(first.errors, []);
  } finally { await first.context.close(); }
  const {context, page, errors} = await open(browser);
  try {
    // ---- the problem hover card
    let m = await marker(page);
    await page.mouse.move(m.x + 1, m.y + 1, {steps: 4});
    await page.locator("#waffle-problem-card:not([hidden])").waitFor({state: "visible", timeout: 1500});
    await page.locator("#waffle-problem-card .ui-tooltip-actions button", {hasText: "Show in messages"}).click();
    await page.waitForFunction(() => document.querySelector(".msg-panel tbody tr[aria-selected=true]") && !globalThis.WaffleMotion?.active());
    let s = await shown(page);
    revealed(s, "hover card");
    assert.equal(s.tab, "Problems");
    // The arrow keys move the selection, and the focus goes with it.
    await page.keyboard.press("ArrowDown");
    const moved = await page.evaluate(() => {const a = document.activeElement; return {row: a?.matches("tr[data-no]"), selected: a?.getAttribute("aria-selected")};});
    assert.deepEqual(moved, {row: true, selected: "true"}, "ArrowDown moves the focus with the selection");

    // ---- hidden by the filter text, a class toggle and a chip, and Messages behind another dock tab
    await page.evaluate(() => {
      const panel = document.querySelector(".msg-panel"), search = panel.querySelector("input[type=search]");
      search.value = "no message says this"; search.dispatchEvent(new Event("input", {bubbles: true}));
      const cls = WaffleMessages.problems().find(r => r.drc === globalThis.__wanted)?.class || "Error";
      [...panel.querySelectorAll(".msg-counter")].find(b => (b.getAttribute("aria-label") || "").toLowerCase().includes(cls === "Error" ? "errors" : cls === "Warning" ? "warnings" : cls.toLowerCase()))?.click();
      [...panel.querySelectorAll(".msg-chip")].find(b => b.textContent === "Schematic").click();
    });
    await page.evaluate(() => WaffleNavHost.canvas().focus());
    const props = page.locator(".dock-tab", {hasText: /^Properties$/});
    if (await props.count()) await props.first().click();
    m = await marker(page);
    await page.mouse.click(m.x, m.y, {button: "right"});
    await page.getByRole("menuitem", {name: "Show in messages"}).click();
    await page.waitForFunction(() => document.activeElement?.matches?.(".msg-panel tr[aria-selected=true]"));
    await page.waitForFunction(() => !globalThis.WaffleMotion?.active());
    s = await shown(page);
    revealed(s, "context menu with the filters hiding it");
    assert.equal(s.query, "", "the filter text that hid it is cleared");
    assert.match(s.status, /cleared .*Schematic.*to show this problem/, "the status bar says what was cleared: " + s.status);
    assert.equal(await page.evaluate(() => [...document.querySelectorAll(".msg-panel .msg-chip[aria-pressed=true]")].map(b => b.textContent).join()), "", "no chip hides it");

    // ---- a Log message far down a long list
    await page.evaluate(() => {
      const rows = Array.from({length: 600}, (_, n) => ({class: n % 5 ? "Info" : "Warning", source: "Import", text: "Synthetic import note " + n}));
      WaffleMessages.show(WaffleNavHost.messageContext(), {title: "Import", group: "Synthetic import", messages: rows, focus: false});
      WaffleMessages.setView("problems");
      globalThis.__wanted = "Synthetic import note 517";
      WaffleNavHost.canvas().focus();
    });
    assert.equal(await page.evaluate(() => WaffleMessages.reveal(m => m.text === "Synthetic import note 517")), true);
    await page.waitForFunction(() => document.activeElement?.matches?.(".msg-panel tr[aria-selected=true]"));
    s = await shown(page);
    revealed(s, "a Log message far down the list");
    assert.equal(s.tab, "Log", "Show in messages switches to the Log tab");
    assert.equal(await page.evaluate(() => WaffleMessages.reveal(() => false)), false, "no match: false, and nothing changes");

    // ---- the Fix buttons of Problems rows belong to those rows (not to the Log row with the same number)
    const fixes = await page.evaluate(async () => {
      await WaffleLazy.need("WaffleDRCFixesUI");
      WaffleMessages.clear();
      WaffleMessages.show(WaffleNavHost.messageContext(), {title: "Synthetic", group: "Synthetic shift", focus: false,
        messages: [1, 2, 3].map(n => ({class: "Info", source: "Import", text: "Synthetic shift " + n}))});
      await WaffleChecks.checkDesign(WaffleNavHost, {});
      WaffleMessages.open(WaffleNavHost.messageContext(), {view: "problems", domain: null, fab: false, waived: false});
      WaffleDRCFixesUI.decorate();
      await new Promise(r => requestAnimationFrame(() => setTimeout(r, 0)));
      const rows = [...document.querySelectorAll(".msg-panel tbody tr[data-no]")];
      return rows.map(tr => {
        const m = WaffleMessages.problems().find(p => p.no === Number(tr.dataset.no));
        const cell = tr.querySelector(".msg-col-text"), words = document.createRange();
        words.selectNodeContents([...cell.childNodes].find(n => n.nodeType === 3));
        return {no: tr.dataset.no, text: m?.text, start: Math.round(words.getClientRects()[0].x), button: !!tr.querySelector(".drc-fix-row"), fixable: !!m?.drc && WaffleDRCFixes.hasFix(m.drc)};
      });
    });
    assert.ok(fixes.some(r => r.fixable), "the board has a fixable violation");
    assert.deepEqual(fixes.filter(r => r.button !== r.fixable), [], "a Problems row has a Fix button exactly when its own violation has a fix");
    assert.equal(new Set(fixes.map(r => r.start)).size, 1, "every message starts on one edge, with a Fix button or without");
    assert.deepEqual(fixes.map(r => r.text).filter(t => /\d(?:mm|mil|ps|V|A|Ω|layers)\b/.test(t)), [], "a space stands between a value and its unit");
    await fixesInTable(page, 20, "mouse");
    const printed = await page.evaluate(async () => {
      const lazy = WaffleLazy, printer = globalThis.WafflePrintReport, ctx = WaffleNavHost.messageContext();
      let resume, title;
      WaffleMessages.show(ctx, {title:"First check", group:"First", messages:[]});
      globalThis.WafflePrintReport = undefined;
      globalThis.WaffleLazy = {...lazy, need:(name,opts) => name === "WafflePrintReport"
        ? new Promise(resolve => {resume = resolve;}) : lazy.need(name,opts)};
      try { document.querySelector(".msg-panel").dispatchEvent(new CustomEvent("atrium-print")); }
      finally { globalThis.WaffleLazy = lazy; globalThis.WafflePrintReport = printer; }
      WaffleMessages.show(ctx, {title:"Second check", group:"Second", messages:[]});
      resume({open:(_, options) => { title = options.report.title; }});
      await Promise.resolve();
      return title;
    });
    assert.equal(printed, "First check", "a delayed print keeps the title of the requested messages");
    assert.deepEqual(errors, []);
  } finally { await context.close(); }
  const touch = await open(browser, {hasTouch: true});
  try {
    await fixesInTable(touch.page, 36, "touch");
    assert.deepEqual(touch.errors, []);
  } finally { await touch.context.close(); }
  console.log("PASS Show in messages: hover card, context menu and reveal() select, scroll to, focus and unhide the exact message on its tab");
};
