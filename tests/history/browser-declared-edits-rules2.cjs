"use strict";
// Copper edits that declare what they change, each run with strict journal verification, then undone
// and redone (tests/support/declared-edits.cjs): polygon pours and the pour manager, the autorouter and
// fanout, length tuning and xSignals, route suggestions; and the records beside them: Insights fixes,
// the Signals panel, variants and the bill of materials.
const assert = require("node:assert/strict");
const {open, step} = require("../support/declared-edits.cjs");

// Clicks the first visible button with this text inside the container (default: the top open dialog).
const press = (page, text, within = "dialog[open]") => page.evaluate(({text, within}) => {
  const roots = [...document.querySelectorAll(within)].reverse();
  for (const root of roots) for (const b of root.querySelectorAll("button")) {
    const label = (b.textContent || "").trim();
    if ((label === text || label.startsWith(text)) && !b.disabled && b.getClientRects().length) { b.click(); return; }
  }
  throw Error("No button “" + text + "” in " + within);
}, {text, within});
// An item of an action menu that a "More" button opened.
const menuItem = (page, text) => page.locator(".nav-menu button, .nav-menu [role=menuitem]").filter({hasText: text}).first().click();
const closeDialogs = page => page.evaluate(() => { for (const d of document.querySelectorAll("dialog[open]")) d.close(); });
const pause = (page, ms = 120) => page.waitForTimeout(ms);

// ---- polygon pours ------------------------------------------------------------------------------------
async function pours(browser) {
  const page = await open(browser, {setup: async () => {
    await WaffleLazy.need(["WafflePolygonPour", "WafflePourManager"]);
    const h = WaffleNavHost, d = h.doc(), P = WafflePolygonPour;
    d.items.push(P.make([[1, 1], [39, 1], [39, 29], [1, 29]], {net: "A1", layer: "Top", name: "Top pour"}),
      P.make([[2, 2], [38, 2], [38, 28], [2, 28]], {net: "B2", layer: "Top", name: "Second pour"}));
    WaffleJournal.record(h.project());
  }});
  try {
    const panel = ".panel-pours";
    // Runs an action that commits `n` undo steps some time later (a repour solves off the main thread first).
    const committed = async (n, run) => {
      const was = await page.evaluate(() => WaffleNavHost.undoSteps().history.length);
      await run();
      await page.waitForFunction(({was, n}) => WaffleNavHost.undoSteps().history.length >= was + n, {was, n});
      await pause(page, 200);
    };
    const row = async name => { await page.locator(panel + " .pm-options [role=option]", {hasText: name}).first().click(); await pause(page); };
    // Manual pours: nothing refills a stale pour behind the steps below.
    await page.evaluate(() => { WaffleNavHost.act("pour-live"); WaffleNavHost.act("pour-manager"); });
    await page.locator(panel + " button", {hasText: "Repour all"}).waitFor();
    // Repour All from the manager fills both pours: the copper and each pour's basis.
    await step(page, "pour manager: repour all", () => committed(1, () => press(page, "Repour all", panel)));
    await row("Top pour");
    await step(page, "pour manager: rename a pour", async () => { const name = page.locator(panel + ' input[data-key="name"]'); await name.fill("Ground"); await name.press("Enter"); });
    await row("Ground");
    await step(page, "pour manager: pour later", async () => { await page.locator(panel + " .pm-detail .ui-toolbar button", {hasText: "More"}).click(); await menuItem(page, "Pour later"); });
    // Shelving a poured polygon strips its copper in the same step.
    await row("Ground");
    await step(page, "pour manager: shelve a poured polygon", () => press(page, "Shelve", panel + " .pm-detail .ui-toolbar"));
    await row("Ground");
    // Restore un-shelves in one step and repours in the next.
    await step(page, "pour manager: restore a shelved polygon", () => committed(2, () => press(page, "Restore", panel + " .pm-detail .ui-toolbar")), {steps: 2});
    // A setting that changes the copper leaves the pour stale; Repour on the row fills it again.
    await row("Ground");
    await step(page, "pour manager: change a pour setting", () => page.locator(panel + ' select[data-key="connectStyle"]').evaluate(s => { s.value = [...s.options].map(o => o.value).find(v => v !== s.value); s.dispatchEvent(new Event("change", {bubbles: true})); }));
    await row("Ground");
    await step(page, "pour manager: repour one pour", () => committed(1, () => press(page, "Repour", panel + " .pm-detail .ui-toolbar")));
    // Repour Selected (the pour's context menu) and Repour All (the Tools command).
    const stale = id => page.evaluate(id => { const h = WaffleNavHost, d = h.doc(), p = d.items.find(i => i.kind === "polygon" && i.name === id); h.edit(() => { p.islandAreaThreshold = (p.islandAreaThreshold || 0) + 1; }, "stale", [p]); h.select([p.id]); }, id);
    await stale("Ground");
    await step(page, "repour the selected pour", () => committed(1, () => page.evaluate(() => WaffleNavHost.act("repour-selected"))));
    await stale("Second pour");
    await step(page, "repour all pours (command)", () => committed(1, () => page.evaluate(() => WaffleNavHost.act("repour"))));
    // Fabrication outputs wait for stale pours to fill: that fill is an edit too.
    await stale("Ground");
    await step(page, "fill stale pours before outputs", () => committed(1, () => page.evaluate(() => { const h = WaffleNavHost; return WafflePolygonPour.settle(h.doc(), h.defs(), {project: h.project()}).then(() => true); })));
    // The pour dialog's Pour edits the polygon and pours it and the pours after it in one step.
    await row("Ground");
    await page.locator(panel + " .pm-detail .ui-toolbar button", {hasText: "More"}).click(); await menuItem(page, "Properties");
    await page.locator("dialog.polygon-pour-dialog[open]").waitFor();
    await step(page, "pour dialog: Pour", async () => {
      await page.evaluate(() => { const i = [...document.querySelectorAll("dialog[open] input")].find(i => i.type === "text" && i.value === "Ground"); i.value = "Ground plane"; i.dispatchEvent(new Event("input", {bubbles: true})); i.dispatchEvent(new Event("change", {bubbles: true})); });
      await press(page, "Pour");
    });
  } finally { await page.close(); }
}

// ---- routing ------------------------------------------------------------------------------------------
// A third part gives two unrouted connections; two short tracks of a differential pair give the length
// tools a group to work on.
const routingBoard = async () => {
  await WaffleLazy.need(["WaffleSignalsPanel", "WaffleSignals", "WaffleLength", "WaffleRouteSuggest", "WaffleMultiRoute", "WaffleXSignals", "WaffleRouter", "WaffleAutorouter"]);
  const h = WaffleNavHost, d = h.doc(), p = h.project();
  d.items.push({id: "br3", kind: "part", ref: "R3", def: "std-r", value: "10k", x: 18, y: 5, angle: 0, layer: "Top", pinNets: {1: "A1", 2: "B2"}},
    {kind: "track", id: "busA", net: "A2", layer: "Top", width: .25, points: [[4, 22], [16, 22]]}, {kind: "track", id: "busB", net: "B1", layer: "Top", width: .25, points: [[4, 23], [12, 23]]});
  WaffleSignalsPanel.actions.makeDiff(p, d, {nets: ["A2", "B1"], name: "PAIR"});
  WaffleJournal.record(p);
};

async function routing(browser) {
  // Autorouter (both engines) and fanout, each on a fresh board.
  for (const engine of ["v1", "v2"]) {
    const page = await open(browser, {setup: routingBoard});
    try {
      const dlg = "dialog.ar-dialog[open]";
      await page.evaluate(() => WaffleNavHost.act("autoroute"));
      await page.locator(dlg).waitFor();
      await page.locator(dlg).getByLabel("Engine", {exact: true}).selectOption(engine);
      await step(page, "autoroute (" + engine + ")", async () => {
        const n = await page.evaluate(() => WaffleNavHost.doc().items.length);
        await press(page, "Route all", dlg);
        if (engine === "v2") { await page.locator(dlg + " button", {hasText: "Accept"}).and(page.locator(":visible")).waitFor(); await press(page, "Accept", dlg); }
        await page.waitForFunction(n => WaffleNavHost.doc().items.length > n, n);
      });
    } finally { await page.close(); }
  }
  {
    const page = await open(browser, {setup: routingBoard});
    try {
      const dlg = "dialog.ar-fanout[open]";
      await page.evaluate(() => WaffleNavHost.act("fanout"));
      await page.locator(dlg).waitFor();
      // Two-pad parts count, connected or not.
      await page.evaluate(dlg => { const c = [...document.querySelectorAll(dlg + " input[type=checkbox]")]; for (const [i, on] of [[0, false], [3, true]]) { c[i].checked = on; c[i].dispatchEvent(new Event("change", {bubbles: true})); } }, dlg);
      await step(page, "fanout", () => press(page, "Fanout", dlg));
    } finally { await page.close(); }
  }
  const page = await open(browser, {setup: routingBoard});
  try {
    // Matched lengths: a group's target and every group's target.
    const len = "dialog.length-dialog[open]";
    await page.evaluate(() => WaffleNavHost.act("length"));
    await page.locator(len).waitFor();
    await step(page, "length: target from longest", () => press(page, "Target from longest", len));
    await page.evaluate(() => { delete WaffleNavHost.doc().lengthTuning; WaffleJournal.record(WaffleNavHost.project()); });
    await step(page, "length: set group targets", () => press(page, "Set group targets", len));
    await closeDialogs(page);
    await step(page, "static phase matching", () => page.evaluate(() => WaffleNavHost.act("phase-tune-static")));
    await page.evaluate(() => WaffleNavHost.act("undo"));
    // Tune bus group previews, then Accept applies the plan.
    await step(page, "bus: accept a tuned group", async () => {
      await page.evaluate(() => { WaffleNavHost.select(["busA", "busB"]); WaffleNavHost.act("bus-tune-group"); });
      await page.locator(".bus-route-hint button", {hasText: "Accept"}).click();
    });
    await page.evaluate(() => WaffleNavHost.act("undo"));
    // Interactive multi-routing: the selected tracks run on to the picked point.
    await step(page, "multi-route to a point", async () => {
      await page.evaluate(() => { const h = WaffleNavHost; h.setTool("select"); h.select(["busA", "busB"]); WaffleMultiRoute.legacy(); });
      await pause(page, 300);
      const at = await page.evaluate(() => { const h = WaffleNavHost, r = h.canvas().getBoundingClientRect(), a = h.view().worldToScreen([30, 26]); return [r.left + a[0], r.top + a[1]]; });
      const n = await page.evaluate(() => WaffleNavHost.doc().items.length);
      await page.mouse.click(...at);
      await page.waitForFunction(n => WaffleNavHost.doc().items.length > n, n);
    });
    // A route suggestion (computed here, as the worker does it) is accepted as copper.
    await step(page, "accept a route suggestion", () => page.evaluate(async () => {
      const h = WaffleNavHost; h.setTool("route");
      const S = WaffleRouteSuggest._state, w = (await h.readConnections()).airwires.find(w => w.net === "A1");
      const q = {net: w.net, from: w.from, to: w.to, fromLayer: "Top"};
      S.result = WaffleRouteSuggest.suggestFor(h.doc(), h.defs(), q, {project: h.project(), revision: h.revision()});
      S.query = {...q, doc: h.doc(), rev: h.revision()}; S.index = 0; S.key = "driver";
      if (!WaffleRouteSuggest.current()) throw Error("No suggestion");
      WaffleRouteSuggest.accept("all");
      h.setTool("select");
    }));
    // The pair offer of the router declares a differential pair in the Signals store.
    await page.evaluate(() => WaffleLazy.need(["WaffleRouteFeel"]));
    await step(page, "declare a pair from the router's offer", () => page.evaluate(() => WaffleRouteFeel.declarePair({name: "OFFER", positive: "A1", negative: "B2", kind: "diff", key: "A1|B2"})));
    // xSignals: the wizard writes paths, classes and rules; pin delays land on the parts.
    const xs = "dialog.xs-dialog[open]";
    await page.evaluate(() => WaffleNavHost.act("xsignal-wizard"));
    await page.locator(xs + " button", {hasText: "Create"}).waitFor();
    const delays = {name: "delays.csv", mimeType: "text/csv", buffer: Buffer.from("Designator,Pin,Delay\nR1,1,12\nR2,2,7\n")};
    const pick = async () => (await Promise.all([page.waitForEvent("filechooser"), press(page, "Import pin delays", xs)]))[0];
    const abandoned = await pick();
    await closeDialogs(page);
    await abandoned.setFiles(delays);
    await page.evaluate(() => WaffleNavHost.act("xsignal-wizard"));
    await page.locator(xs + " button", {hasText: "Create"}).waitFor();
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().items.some(i => i.pinDelays)), false);
    await step(page, "xSignals: import pin delays and create from the refreshed preview", async () => {
      await (await pick()).setFiles(delays);
      await page.waitForFunction(() => WaffleNavHost.doc().items.some(i => i.pinDelays));
      await press(page, "Create", xs);
    }, {steps: 2});
  } finally { await page.close(); }
}

// ---- records beside the copper ------------------------------------------------------------------------
// The panels' own edit wrappers: the Signals panel, Variant Management, a saved BOM view, an Insights fix
// from its card and a dismissal. (What each action declares is checked action by action in the unit
// suites: tests/editor/signals-panel.cjs, tests/project/variants.cjs, tests/formats/bom.cjs,
// tests/formats/bom-optimiser.cjs, tests/checks/insights.cjs, tests/checks/insights-intent.cjs.)
async function records(browser) {
  const page = await open(browser);
  try {
    // Signals: a differential signal from two selected tracks, then a single-ended one.
    const sig = ".panel-signals";
    await page.evaluate(() => { WaffleNavHost.select(["trackA1", "trackB1"]); WaffleNavHost.act("signals-panel"); });
    await page.locator(sig + " button", {hasText: "Make diff"}).waitFor();
    await step(page, "signals: make a differential signal", () => press(page, "Make diff", sig));
    await page.evaluate(() => WaffleNavHost.select(["trackA2"]));
    await step(page, "signals: new signal", () => press(page, "New", sig));
    // Variants: a new variant, a part not fitted in the base design (its DNP flag), the active variant.
    const vr = "dialog.variants-dialog[open]";
    await page.evaluate(() => WaffleNavHost.act("variants"));
    await page.locator(vr).waitFor();
    await step(page, "variants: not fitted in the base design", async () => { await page.locator(vr + ' input[aria-label="Select R1"]').check(); await press(page, "Not fitted", vr); });
    // A new variant: the side list's + adds a row named in place; Enter keeps the name.
    await step(page, "variants: new variant", async () => {
      await page.locator(vr + ' button[aria-label="New variant"]').click();
      const name = page.locator(vr + ' input[aria-label="New variant name"]');
      await name.fill("Lite"); await name.press("Enter");
    });
    await step(page, "variants: not fitted in a variant", async () => { await page.locator(vr + ' input[aria-label="Select R2"]').check(); await press(page, "Not fitted", vr); });
    // The side list chooses with the keys, as on main: one tab stop, ↑/↓, Home and End move the choice.
    const side = page.locator(vr + " .ui-manager-side [role=listbox]");
    const chosen = () => page.evaluate(sel => { const d = document.querySelector(sel); return [d.querySelector(".ui-manager-bar .ui-section-title").textContent,
      document.activeElement?.closest?.("[role=option]")?.querySelector(".ui-row-title")?.textContent, d.querySelectorAll(".ui-manager-side [role=option][tabindex='0']").length]; }, vr);
    await side.locator("[role=option]").first().click();
    assert.deepEqual(await chosen(), ["Base design", "Base design", 1]);
    await page.keyboard.press("ArrowDown");
    assert.deepEqual(await chosen(), ["Lite", "Lite", 1], "↓ chooses the next variant");
    await page.keyboard.press("Home");
    assert.deepEqual(await chosen(), ["Base design", "Base design", 1], "Home chooses the first");
    await page.keyboard.press("End");
    assert.deepEqual(await chosen(), ["Lite", "Lite", 1], "End chooses the last");
    // A variant's description: its own small dialog, from the row's context menu and from the Actions menu. Set,
    // changed, then cleared by saving it empty; the dialog shows the stored value each time it opens.
    const describe = async (open, value, before) => {
      await open();
      const dialog = page.getByRole("dialog", {name: "Description · Lite", exact: true}), box = dialog.getByRole("textbox", {name: "Description"});
      assert.equal(await box.inputValue(), before, "the dialog shows the stored description");
      await box.fill(value);
      await dialog.getByRole("button", {name: "Save", exact: true}).click();
      await dialog.waitFor({state: "detached"});
      assert.equal(await page.evaluate(() => WaffleNavHost.project().variants.find(v => v.name === "Lite").description), value || undefined);
      // The keyboard stays in Variant management: on the variant's row from its menu, on Actions from Actions.
      await page.waitForFunction(from => {
        const a = document.activeElement;
        return from === "row" ? a?.matches(".ui-manager-side .ui-row") && a.textContent.includes("Lite") : a?.textContent.trim().startsWith("Actions");
      }, open === fromRow ? "row" : "actions");
    };
    // The menu item is pressed as soon as it is there: the menu still slides in.
    const describeItem = () => page.locator(".nav-menu [role=menuitem]").filter({hasText: "Edit description…"}).first().evaluate(b => b.click());
    const fromRow = async () => { await page.locator(vr + " .ui-manager-side .ui-row").filter({hasText: "Lite"}).click({button: "right"}); await describeItem(); };
    const fromActions = async () => { await page.locator(vr).getByRole("button", {name: "Actions"}).click(); await describeItem(); };
    await step(page, "variants: set a description", () => describe(fromRow, "Assembly without the display", ""));
    await step(page, "variants: change a description", () => describe(fromActions, "Assembly without the LCD", "Assembly without the display"));
    await step(page, "variants: clear a description", () => describe(fromRow, "", "Assembly without the LCD"));
    // The bin: on a variant's row only (not the base design), shown on the chosen row and on hover, hidden at rest.
    // It asks as the menu's Delete does; Tab from the chosen row reaches it, and nothing deletes without the confirm.
    for (const name of ["Spare", "Extra"]) await step(page, "variants: new variant " + name, async () => {
      await page.locator(vr + ' button[aria-label="New variant"]').click();
      const field = page.locator(vr + ' input[aria-label="New variant name"]');
      await field.fill(name); await field.press("Enter");
    });
    const sideRows = page.locator(vr + " .ui-manager-side [role=option]");
    const rowOf = name => sideRows.filter({has: page.locator(".ui-row-title", {hasText: new RegExp("^" + name + "$")})});
    // By its label: a bin at rest is hidden, so it is out of the accessibility tree until its row shows it.
    const binOf = name => rowOf(name).locator(`.ui-row-actions button[aria-label="Delete ${name}"]`);
    const shown = name => binOf(name).evaluate(b => getComputedStyle(b).visibility === "visible");
    const names = () => page.evaluate(() => WaffleNavHost.project().variants.map(v => v.name));
    // Every row is one line high: a long name is cut with an ellipsis (the row's tooltip shows it whole), as drawn.
    assert.deepEqual(await sideRows.evaluateAll(rows => [...new Set(rows.map(r => r.getBoundingClientRect().height))].length === 1 &&
      rows.every(r => getComputedStyle(r.querySelector(".ui-row-title")).whiteSpace === "nowrap")), true, "side rows share one height and cut their names");
    assert.equal(await rowOf("Base design").locator(".ui-row-actions button").count(), 0, "the base design has no bin");
    for (const name of ["Lite", "Spare", "Extra"]) assert.equal(await binOf(name).count(), 1, name + " has a bin");
    await rowOf("Lite").click(); await page.mouse.move(1, 1);
    assert.deepEqual([await shown("Lite"), await shown("Spare")], [true, false], "the chosen row shows its bin, a row at rest hides it");
    await rowOf("Spare").hover();
    assert.equal(await shown("Spare"), true, "hover shows the bin");
    const confirm = page.locator(vr + " .variants-confirm");
    await rowOf("Lite").focus(); await page.keyboard.press("Tab");
    assert.equal(await binOf("Lite").evaluate(b => b === document.activeElement), true, "Tab from the chosen row reaches its bin");
    await page.keyboard.press("Enter");
    await confirm.waitFor();
    assert.deepEqual(await names(), ["Lite", "Spare", "Extra"], "the bin's key asks first and deletes nothing");
    await confirm.getByRole("button", {name: "Cancel", exact: true}).click();
    const focusedRow = () => page.evaluate(() => document.activeElement?.closest?.("[role=option]")?.querySelector(".ui-row-title")?.textContent ?? document.activeElement?.tagName);
    await step(page, "variants: delete by the bin", async () => {
      await rowOf("Spare").hover(); await binOf("Spare").click();
      await confirm.getByRole("button", {name: "Delete Spare", exact: true}).click();
      await page.waitForFunction(() => !WaffleNavHost.project().variants.some(v => v.name === "Spare"));
    });
    assert.deepEqual(await names(), ["Lite", "Extra"]);
    await page.waitForFunction(() => document.activeElement?.closest?.("[role=option]")?.textContent.includes("Extra"));
    assert.equal(await focusedRow(), "Extra", "after a delete the focus is on the next row");
    await step(page, "variants: delete by the menu", async () => {
      await rowOf("Extra").click({button: "right"});
      await page.locator(".nav-menu [role=menuitem]").filter({hasText: /^Delete$/}).first().evaluate(b => b.click());
      await confirm.getByRole("button", {name: "Delete Extra", exact: true}).click();
      await page.waitForFunction(() => !WaffleNavHost.project().variants.some(v => v.name === "Extra"));
    });
    await page.waitForFunction(() => document.activeElement?.closest?.("[role=option]")?.textContent.includes("Lite"));
    assert.equal(await focusedRow(), "Lite", "the last row's delete puts the focus on the previous row");
    await page.evaluate(() => WaffleNavHost.act("undo"));
    assert.deepEqual(await names(), ["Lite", "Extra"], "undo brings the deleted variant back");
    await closeDialogs(page);
    // Bill of materials: a view saved in the project, then deleted.
    const bom = "dialog.bom-dialog[open]";
    await page.evaluate(() => WaffleNavHost.act("bom"));
    await page.locator(bom).waitFor();
    await step(page, "BOM: save a view", async () => { await page.locator(bom + ' input[aria-label="View name"]').fill("Purchasing"); await press(page, "Save view", bom); });
    await step(page, "BOM: delete a view", () => press(page, "Delete", bom));
    await closeDialogs(page);
    // Insights: a fix applied from its card says what it changed through the list it is handed; a
    // dismissal writes the project's Insights record.
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleInsights", "WaffleInsightsUI", "WafflePrefs"]);
      WafflePrefs.set(Object.fromEntries(WaffleInsights.enabledChecks("pcb").map(c => ["insights.check." + c.id, false])));
      WaffleInsights.register({id: "driver-width", kind: "pcb", title: "Driver width", run: ctx => {
        const t = ctx.doc.items.find(i => i.id === "trackB2");
        return t && t.width < .3 ? [{at: t.points[0].slice(), objects: [t.id], message: "Widen this track", fix: {label: "Widen",
          apply(doc, _project, _defs, touched) { const it = doc.items.find(i => i.id === "trackB2"); it.width = .4; touched?.push({doc, items: [it]}); return [it.id]; }}}] : [];
      }});
      WaffleInsightsUI.schedule({force: true, now: true});
    });
    await page.waitForFunction(() => WaffleInsightsUI.current().some(x => x.check === "driver-width"));
    await step(page, "insights: apply a fix from its card", async () => {
      await page.evaluate(() => WaffleInsightsUI.open(WaffleInsightsUI.current().find(x => x.check === "driver-width"), {focus: true}));
      await page.locator(".insight-card:visible .insight-fix").click();
    });
    await page.evaluate(() => { WaffleNavHost.act("undo"); WaffleInsightsUI.schedule({force: true, now: true}); });
    await page.waitForFunction(() => WaffleInsightsUI.current().some(x => x.check === "driver-width"));
    await step(page, "insights: dismiss a hint", async () => {
      await page.evaluate(() => WaffleInsightsUI.open(WaffleInsightsUI.current().find(x => x.check === "driver-width"), {focus: true}));
      await page.locator(".insight-card:visible button", {hasText: /^Dismiss$/}).first().click();
    });
  } finally { await page.close(); }
}

async function test(browser) {
  await records(browser);
  await routing(browser);
  await pours(browser);
}
module.exports = test;
if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})})
    .then(async browser => { try { await test(browser); console.log("ok - declared copper and record edits"); } finally { await browser.close(); } })
    .catch(e => { console.error(e); process.exit(1); });
}
