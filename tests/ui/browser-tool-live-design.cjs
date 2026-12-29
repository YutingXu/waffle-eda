"use strict";
// The eight CAD tools on WaffleShell.openTool are not modal: the design keeps changing while
// they are open. This suite opens each one from its editor command and checks that a tool
// follows the live design instead of the one it was opened on.
// Run: node tests/ui/browser-tool-live-design.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const TOOLS = [
  ["board-shape", "board-shape", "Board shape"],
  ["via-fence", "via-fence", "Via fencing"],
  ["component-classes", "component-classes", "Component classes"],
  ["panelize", "panelize", "Panelize"],
  ["eco", "eco", "Update PCB from schematics"],
  ["si-analysis", "si", "Signal integrity"],
  ["pdn-analysis", "pdn", "PDN analyser"],
  ["thermal-map", "thermal", "Thermal analysis"],
];

async function testToolLiveDesign(browser) {
  const page = await browser.newPage({viewport: {width: 1500, height: 950}, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(10000);
  const frames = (n = 3) => page.evaluate(n => new Promise(done => {
    const step = () => --n ? requestAnimationFrame(step) : done();
    requestAnimationFrame(step);
  }), n);
  const surface = id => page.locator('[data-tool-surface="' + id + '"]');
  const openTool = async (action, id) => {
    await page.evaluate(a => WaffleNavHost.act(a), action);
    await surface(id).waitFor();
    await frames();
  };
  const closeTool = async id => {
    await page.evaluate(id => WaffleToolSurface.get(id)?.close(), id);
    await surface(id).waitFor({state: "detached"});
  };
  const board = () => page.evaluate(() => WaffleNavHost.project().documents.find(d => d.kind === "pcb").id);

  try {
    await page.goto(pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText: "Sensor board"}).waitFor();
    const boardId = await board();
    await page.evaluate(id => WaffleNavHost.selectDocument(id), boardId);
    await frames();

    // 1. Every tool opens on the tool surface from its command, is named, and closes cleanly.
    for (const [action, id, title] of TOOLS) {
      await page.evaluate(id => WaffleNavHost.selectDocument(id), boardId);
      await openTool(action, id);
      const seen = await surface(id).evaluate(root => ({
        region: root.getAttribute("aria-label"), heading: root.querySelector(".ui-tool-title")?.textContent,
        close: root.querySelector(".ui-tool-controls .ui-tool-close-btn")?.getAttribute("aria-label"),
        content: root.querySelector(".ui-tool-content").childElementCount > 0,
      }));
      assert.deepEqual(seen, {region: title, heading: title, close: "Close " + title, content: true}, id + " opens as a named tool surface");
      await closeTool(id);
      assert.equal(await page.evaluate(id => WaffleToolSurface.list().includes(id), id), false, id + " closes");
    }

    // 1b. Closing Component Classes after filtering its members removes every editor listener it
    //     added and disposes the filter's query field (#376: onClose threw before its teardown).
    await page.evaluate(() => {
      const H = WaffleNavHost, on = H.on, live = window.__ccListeners = new Set();
      window.__ccOn = on;
      H.on = (type, fn, opts) => { const off = on.call(H, type, fn, opts), entry = {type}; live.add(entry); return () => { live.delete(entry); return off(); }; };
    });
    await openTool("component-classes", "component-classes");
    const added = await page.evaluate(() => { WaffleNavHost.on = window.__ccOn; return window.__ccListeners.size; });
    assert.ok(added > 0, "Component Classes listens to the editor while open");
    const members = surface("component-classes").getByRole("searchbox", {name: "Filter class members"});
    await members.click();
    await members.pressSequentially("R");
    await page.waitForFunction(() => document.querySelector('[aria-label="Filter class members"]')?.dataset.queryFilter === "true");
    await page.evaluate(() => { window.__ccSearch = document.querySelector('[aria-label="Filter class members"]'); });
    await closeTool("component-classes");
    assert.deepEqual(await page.evaluate(() => ({listeners: window.__ccListeners.size, queryField: window.__ccSearch.dataset.queryFilter ?? null})),
      {listeners: 0, queryField: null}, "closing Component Classes tears down its listeners and query field");
    assert.deepEqual(errors, [], "Component Classes closes without page errors");

    // 2. ECO: a design edit made while the tool is open makes the change list stale. Validate and
    //    Execute are held until a re-compare, so the old list cannot be written to the board.
    await page.evaluate(() => {
      const H = WaffleNavHost, sheet = H.project().documents.find(d => d.kind === "schematic");
      H.selectDocument(sheet.id);
      const part = sheet.items.find(i => i.kind === "part" && typeof i.value === "string");
      window.__ecoPart = part.id;
      H.edit(() => { part.value = part.value + " A"; });
    });
    await openTool("eco", "eco");
    // Sync settings… rides in the float's tab strip, and is no taller than the strip's own controls.
    const gear = await page.evaluate(() => {
      const g = document.querySelector(".eco-gear"), strip = g.closest(".dock-tabs");
      const tall = n => Math.round(n?.getBoundingClientRect().height || 0);
      return {inStrip: !!strip, height: tall(g), popOut: tall(strip?.querySelector(".ui-tool-strip-end > .ui-icon-button:not([hidden])"))};
    });
    assert.ok(gear.inStrip && gear.popOut > 0 && gear.height === gear.popOut, "Sync settings… is in the tab strip at its control height: " + JSON.stringify(gear));
    const eco = surface("eco"), execute = eco.locator(".ui-tool-foot button").last(), validate = eco.locator(".ui-tool-foot button", {hasText: "Validate"});
    await eco.locator(".eco-row").first().waitFor();
    await assert.doesNotReject(execute.waitFor());
    assert.equal(await execute.isDisabled(), false, "Execute is offered for a fresh change list");
    assert.equal(await eco.locator(".eco-stale").isHidden(), true, "no stale notice on a fresh list");
    await page.evaluate(() => {
      const H = WaffleNavHost, sheet = H.project().documents.find(d => d.kind === "schematic");
      H.edit(() => { sheet.items.find(i => i.id === window.__ecoPart).value += " B"; });
    });
    await eco.locator(".eco-stale").waitFor({state: "visible"});
    assert.deepEqual([await execute.isDisabled(), await validate.isDisabled()], [true, true], "a stale change list cannot be validated or executed");
    await eco.locator(".eco-stale button", {hasText: "Re-compare"}).click();
    await eco.locator(".eco-stale").waitFor({state: "hidden"});
    await eco.locator(".eco-row").first().waitFor();
    await page.waitForFunction(() => ![...document.querySelectorAll('[data-tool-surface="eco"] .ui-tool-foot button')].pop().disabled);
    const text = await eco.locator(".eco-changes-table").innerText();
    assert.match(text, / A B/, "the re-compared list carries the value as it is now");
    // Docked, the Message and Never sync columns are hidden; the focused change keeps both reachable.
    await page.evaluate(() => WaffleToolSurface.get("eco").dock("right"));
    await frames(4);
    await eco.locator(".eco-row .ui-row-title").first().click();
    const narrow = await eco.evaluate(root => ({
      column: getComputedStyle(root.querySelector(".eco-row-tools")).display,
      detail: getComputedStyle(root.querySelector(".eco-detail-narrow")).display,
      never: !!root.querySelector(".eco-detail-narrow .eco-never")?.getClientRects().length,
    }));
    assert.deepEqual(narrow, {column: "none", detail: "flex", never: true}, "a docked ECO keeps Never sync in the detail strip");
    await closeTool("eco");

    // 3. Via Fencing: the board changes while the tool is open (an edit, an undo). The tool plans
    //    again against the board as it is and places its vias there, not on what it saw when it opened.
    await page.evaluate(id => WaffleNavHost.selectDocument(id), boardId);
    await page.evaluate(() => { const H = WaffleNavHost; H.edit(() => { H.doc().name = H.doc().name + ""; }); });
    await openTool("via-fence", "via-fence");
    const fence = surface("via-fence");
    await fence.locator(".vf-tabs [data-mode=edge]").click();
    const place = fence.locator(".ui-tool-foot .vf-primary");
    await page.waitForFunction(() => /Place \d+ vias/.test(document.querySelector('[data-tool-surface="via-fence"] .vf-primary')?.textContent || ""));
    // A larger outline needs more edge vias: the plan follows the edit without a touch on the tool.
    const planned0 = +(await place.textContent()).match(/\d+/)[0];
    await page.evaluate(() => { const H = WaffleNavHost; H.edit(() => { const d = H.doc(); d.outline = d.outline.map(p => [p[0] * 1.5, p[1] * 1.5]); delete d.boardShape; }); });
    await page.waitForFunction(n => { const m = /Place (\d+) vias/.exec(document.querySelector('[data-tool-surface="via-fence"] .vf-primary')?.textContent || ""); return m && +m[1] !== n; }, planned0);
    assert.ok(+(await place.textContent()).match(/\d+/)[0] > planned0, "the fence is planned again when the board changes under the open tool");
    const before = await page.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "via").length);
    // An edit followed by undo leaves the editor on a new project object.
    await page.evaluate(() => { const H = WaffleNavHost; H.edit(() => { H.doc().items.push({id: "tmp-live", kind: "text", x: 1, y: 1, text: "tmp", layer: "Top Overlay"}); }); H.act("undo"); });
    await frames(6);
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().items.some(i => i.id === "tmp-live")), false, "the undo took effect");
    await page.waitForFunction(() => /Place \d+ vias/.test(document.querySelector('[data-tool-surface="via-fence"] .vf-primary')?.textContent || ""));
    const planned = +(await place.textContent()).match(/\d+/)[0];
    await place.click();
    await surface("via-fence").waitFor({state: "detached"});
    const after = await page.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "via").length);
    assert.equal(after - before, planned, "Place adds its vias to the live board after an undo");
    // Edit… on a placed fence reaches the open tool: it switches to regenerating that fence.
    await openTool("via-fence", "via-fence");
    assert.match(await place.textContent(), /^Place/, "a plain open starts a new fence");
    await page.evaluate(() => { const H = WaffleNavHost, v = H.doc().items.find(i => i.kind === "via" && String(i.groupId || "").startsWith("fence:")); H.select([v.id]); H.act("via-fence"); });
    await page.waitForFunction(() => document.querySelector('[data-tool-surface="via-fence"] .vf-primary')?.textContent === "Regenerate");
    assert.equal(await surface("via-fence").count(), 1, "the open tool is reused, not duplicated");
    await closeTool("via-fence");
    // Another board comes to the front while the tool is open: the fence belongs to that board now.
    await page.evaluate(() => WaffleNavHost.select([]));
    await openTool("via-fence", "via-fence");
    await fence.locator(".vf-tabs [data-mode=edge]").click();
    await page.waitForFunction(() => /Place \d+ vias/.test(document.querySelector('[data-tool-surface="via-fence"] .vf-primary')?.textContent || ""));
    await page.evaluate(() => {
      const H = WaffleNavHost, p = H.project(), a = H.doc(), b = JSON.parse(JSON.stringify(a));
      b.id = "board-b"; b.name = "Board B"; b.items = b.items.filter(i => i.kind !== "via"); delete b.fences;
      H.edit(() => { p.documents.push(b); });
      H.selectDocument("board-b");
    });
    await frames(6);
    await page.waitForFunction(() => /Place \d+ vias/.test(document.querySelector('[data-tool-surface="via-fence"] .vf-primary')?.textContent || ""));
    const vias = () => page.evaluate(() => Object.fromEntries(WaffleNavHost.project().documents.filter(d => d.kind === "pcb").map(d => [d.id === "board-b" ? "b" : "a", d.items.filter(i => i.kind === "via").length])));
    const viasBefore = await vias(), plannedB = +(await place.textContent()).match(/\d+/)[0];
    await place.click();
    await surface("via-fence").waitFor({state: "detached"});
    assert.deepEqual(await vias(), {a: viasBefore.a, b: viasBefore.b + plannedB}, "after a switch to another board, Place adds the fence to that board");
    // Once the project it was opened for is no longer in front, the tool closes instead of reading the board that is.
    const seen = await page.evaluate(async id => {
      const H = WaffleNavHost, command = WaffleProjectSession.command(H, {live: true}), previews = [];
      let front = true;
      await WaffleViaFenceUI.open({...command, isCurrent: () => front, revision: H.revision, selection: () => [], select() {}, preview: p => previews.push(p)}, {mode: "edge"});
      const open = () => !!document.querySelector('[data-tool-surface="via-fence"]'), opened = open();
      previews.length = 0;
      front = false;
      H.selectDocument(id);
      return {opened, open: open(), planned: previews.some(Boolean)};
    }, boardId);
    assert.deepEqual(seen, {opened: true, open: false, planned: false});
    await page.evaluate(id => { const H = WaffleNavHost; H.selectDocument(id); H.edit(() => { const p = H.project(); p.documents.splice(p.documents.findIndex(d => d.id === "board-b"), 1); }); }, boardId);
    await frames(4);

    // 4. Panelize: New panel creates a second panel, and the open tool moves to it.
    await page.evaluate(id => WaffleNavHost.selectDocument(id), boardId);
    await openTool("panelize", "panelize");
    const panels = () => page.evaluate(() => WaffleNavHost.project().documents.filter(d => d.kind === "panel").map(d => d.id));
    const first = await panels();
    assert.equal(first.length, 1, "Panelize creates a panel for the board");
    await page.evaluate(async () => { const P = await WaffleLazy.need("WafflePanel"); await P.open(WaffleNavHost, {create: true}); });
    await frames(4);
    const both = await panels(), created = both.find(id => !first.includes(id));
    assert.ok(created, "New panel creates a second panel");
    // A field edit in the tool now lands on the new panel.
    const edited = await page.evaluate(async created => {
      const root = document.querySelector('[data-tool-surface="panelize"]');
      const field = [...root.querySelectorAll("input[type=number], input.ui-field-number")].find(i => i.getClientRects().length && !i.disabled);
      const doc = id => WaffleNavHost.project().documents.find(d => d.id === id);
      const snap = id => JSON.stringify(doc(id).panel);
      const ids = WaffleNavHost.project().documents.filter(d => d.kind === "panel").map(d => d.id), old = ids.find(id => id !== created);
      const was = {old: snap(old), created: snap(created)};
      field.focus(); field.value = String((+field.value || 1) + 1);
      field.dispatchEvent(new Event("input", {bubbles: true})); field.dispatchEvent(new Event("change", {bubbles: true}));
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
      return {oldChanged: snap(old) !== was.old, createdChanged: snap(created) !== was.created};
    }, created);
    assert.deepEqual(edited, {oldChanged: false, createdChanged: true}, "after New panel the tool edits the new panel, not the first");
    await closeTool("panelize");

    // 5. Board Shape: a second open switches tab on the open tool.
    await page.evaluate(id => WaffleNavHost.selectDocument(id), boardId);
    await openTool("board-dimensions", "board-shape");
    const tab = () => surface("board-shape").locator(".bsh-tab[aria-selected=true]").textContent();
    assert.equal(await tab(), "Dimensions and corners");
    await page.evaluate(() => WaffleNavHost.act("board-wizard"));
    await page.waitForFunction(() => document.querySelector('[data-tool-surface="board-shape"] .bsh-tab[aria-selected=true]')?.textContent === "Board wizard");
    // The Dimensions tab repaints from the live outline: a width typed after a canvas edit resizes that outline.
    await page.evaluate(() => WaffleNavHost.act("board-dimensions"));
    await page.waitForFunction(() => document.querySelector('[data-tool-surface="board-shape"] .bsh-tab[aria-selected=true]')?.textContent === "Dimensions and corners");
    const shown = async () => surface("board-shape").locator(".bsh-panel:not([hidden]) .bsh-caption").textContent();
    const summary0 = await shown();
    await page.evaluate(() => { const H = WaffleNavHost; H.edit(() => { const d = H.doc(); d.outline = d.outline.map(p => [p[0] * 2, p[1]]); delete d.boardShape; }); });
    await frames(4);
    assert.notEqual(await shown(), summary0, "the Dimensions tab repaints when the outline changes on the canvas");
    await closeTool("board-shape");

    assert.deepEqual(errors, [], "zero page errors");
    console.log("browser-tool-live-design: ok");
  } finally {
    await page.close();
  }
}

module.exports = testToolLiveDesign;

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"},
    browser => testToolLiveDesign(browser),
    error => { console.error(error); process.exitCode = 1; });
}
