"use strict";

// Bill of Materials beta fixes in real Chrome: the DNP toggle explains itself and lists the
// do-not-populate parts, the Columns side panel shows a column and remembers itself, scrolling stays
// inside a frame budget, and every select opens its option list on the field in several dialogs.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const root = path.resolve(__dirname, "../..");
const appUrl = pathToFileURL(path.join(root, "app", "index.html")).href;

// A project with `lines` distinct resistor lines (every 97th part is DNP) on schematic and board.
async function bomProject(page, lines) {
  await page.evaluate(async lines => {
    const p = WaffleParts.example(), [sch, brd] = p.documents;
    const base = sch.items.find(i => i.ref === "R1"), mate = brd.items.find(i => i.ref === "R1");
    for (let i = 0; i < lines; i++) {
      const ref = "R" + (100 + i), value = (1 + i) + " Ω", link = "bom-ui-" + i;
      sch.items.push({...Waffle.clone(base), id: "s" + i, ref, value, link, x: (i % 40) * 8, y: 20 + Math.floor(i / 40) * 6, dnp: i % 97 === 5});
      brd.items.push({...Waffle.clone(mate), id: "b" + i, ref, value, link, x: (i % 40) * 3, y: 10 + Math.floor(i / 40) * 3});
    }
    await WaffleNavHost.replaceProject(p, {force: true, dirty: false});
  }, lines);
  await page.waitForFunction(() => WaffleNavHost.project().documents[0].items.some(i => i.id === "s0"));
}
async function openBom(page) {
  await page.evaluate(() => WaffleNavHost.act("bom"));
  const dialog = page.locator("dialog.bom-dialog[open]");
  await dialog.waitFor();
  await page.waitForFunction(() => document.querySelector(".ui-sheet-grid tbody tr.bom-line"));
  return dialog;
}
async function closeBom(page) {
  await page.evaluate(() => document.querySelector("dialog.bom-dialog[open]")?.close());
  await page.locator("dialog.bom-dialog").waitFor({state: "detached"});
}
const lineCount = page => page.evaluate(() => Number(/(\d+) lines?/.exec(document.querySelector("dialog.bom-dialog .ui-dialog-status").textContent)?.[1]));

async function delayedReports(page) {
  const result = await page.evaluate(async () => {
    const p = WaffleNavHost.project(), O = WaffleBOMOptimiser, R = globalThis.WafflePrintReport, lazy = WaffleLazy;
    const replies = [], reply = sku => replies.shift()({lines:new Map([["x", {offers:[{supplier:"test", sku, stock:999, lifecycle:"unknown", priceBreaks:[]}]}]])});
    const supplier = {id:"test", network:true, configured:() => true};
    globalThis.WaffleBOMOptimiser = {...O, providers:new Map([["test", supplier]]), provider:() => supplier,
      loadSettings:() => ({providers:{test:{enabled:true}}}), price:() => new Promise(resolve => { replies.push(resolve); })};
    globalThis.WafflePrintReport = null;
    try {
      const run = async change => {
        let live = structuredClone(p), exports = 0, prints = 0, revision = 0, authored = 0;
        globalThis.WaffleLazy = {...lazy, need:async name => name === "WafflePrintReport" ? {open:() => { prints++; }} : lazy.need(name)};
        const d = WaffleBOMUI.open({project:live, currentProject:() => live, revision:() => revision, authoredRevision:() => authored,
          edit(fn) { fn(); revision++; authored++; }, exportFile:async () => { exports++; return true; }});
        const click = label => [...d.querySelectorAll("button")].find(b => b.textContent === label).click();
        click("Find offers");
        if (change === "two lines") {
          // The person goes on to the next line and asks for its offers too: each reply reaches its own line.
          d.querySelectorAll("tr.bom-line")[1].cells[1].dispatchEvent(new MouseEvent("mousedown", {bubbles:true}));
          click("Find offers");
          const shown = [];
          for (const sku of ["FIRST", "SECOND"]) {
            reply(sku);
            await new Promise(resolve => setTimeout(resolve, 0));
            shown.push(d.querySelector(".bom-sol-parts").textContent.slice(0, 6), d.querySelector(".bom-offers")?.textContent.includes(sku) ?? false);
          }
          d.close();
          return shown;
        }
        if (change === "source") {
          const source = d.querySelector('select[aria-label="BOM source"]');
          source.value = [...source.options].find(o => !o.selected).value;
          source.dispatchEvent(new Event("change", {bubbles:true}));
          reply("TEST");
          await new Promise(resolve => setTimeout(resolve, 0));
          const said = d.querySelector(".ui-dialog-status .ui-status-text").textContent;
          d.close();
          return said;
        }
        click("Print…");
        click("Export…");
        if (change === "switch") live = structuredClone(live);
        if (change === "edit") {
          for (const doc of live.documents) doc.items = [];
          authored++;
        }
        if (change !== "switch") revision++;
        const typed = d.querySelector(".pc-in-mpn");
        typed.focus(); typed.value = "TYPED-1";
        reply("TEST");
        await new Promise(resolve => setTimeout(resolve, 0));
        const offers = d.querySelectorAll(".bom-offers li").length;
        const kept = d.querySelector(".pc-in-mpn").value === "TYPED-1" && document.activeElement === typed;
        d.querySelector('input[aria-label="View name"]').value = "Test";
        click("Save view");
        click("Export…");
        await new Promise(resolve => setTimeout(resolve, 0));
        d.close();
        return [exports, prints, offers, kept];
      };
      return [await run("repour"), await run("switch"), await run("edit"), await run("two lines"), await run("source")];
    } finally { globalThis.WaffleBOMOptimiser = O; globalThis.WafflePrintReport = R; globalThis.WaffleLazy = lazy; }
  });
  assert.deepEqual(result, [[2, 1, 1, true], [0, 0, 0, true], [0, 0, 0, true], ["Line 2", false, "Line 2", true], "The lines have changed. Find offers again."],
    "a repour keeps the BOM current, but Save view cannot revive stale lines; a supplier reply keeps the choice being typed and reaches the line that asked, or says that the lines have changed");
}

async function dnp(page) {
  const dialog = await openBom(page);
  const toggle = dialog.getByRole("checkbox", {name: "Show DNP parts"});
  assert.equal(await toggle.count(), 1, "the DNP control is a labelled checkbox");
  const description = await toggle.evaluate(n => document.getElementById(n.getAttribute("aria-describedby"))?.textContent || "");
  assert.match(description, /do not populate/i, "the DNP control describes what DNP means");
  assert.match(description, /Not Fitted/, "the description names the variant model");
  assert.equal(await dialog.getByRole("button", {name: "DNP", exact: true}).count(), 0, "no unexplained DNP button");
  assert.equal(await dialog.getByRole("button", {name: "Columns", exact: true}).count(), 0, "no Columns button: the chooser is a side panel");
  const before = await lineCount(page);
  assert.equal(await dialog.locator("tr.is-dnp").count(), 0);
  await toggle.check();
  const after = await lineCount(page);
  assert.ok(after > before, `showing DNP parts adds their lines (${before} -> ${after})`);
  assert.ok(await dialog.locator("tr.is-dnp").count() > 0, "DNP lines are drawn struck through");
  await toggle.uncheck();
  assert.equal(await lineCount(page), before);
  // The excluded parts, and why, are a closed section under the lines; its DNP entry turns the toggle on.
  const excluded = dialog.locator("#bom-excluded");
  assert.match(await excluded.locator("summary").textContent(), /excluded/);
  await excluded.locator("summary").click();
  assert.equal(await excluded.evaluate(n => n.open), true, "the excluded section opens the list");
  assert.match(await excluded.textContent(), /DNP \(do not populate\)/);
  await excluded.getByRole("button", {name: "Show in the lines"}).click();
  assert.equal(await toggle.isChecked(), true, "the excluded list shows the DNP parts");
  assert.match(await dialog.locator(".ui-dialog-status").textContent(), /\d+ DNP/, "the status counts the DNP parts");
  await toggle.uncheck();
  await closeBom(page);
  console.log("PASS BOM DNP toggle: labelled, described, toggles the excluded DNP parts; the excluded list");
}

async function columnsPanel(page) {
  let dialog = await openBom(page);
  const panel = dialog.locator("aside#bom-columns");
  assert.equal(await panel.isVisible(), true, "the Columns panel is part of the BOM view");
  const show = panel.getByRole("checkbox", {name: "Show Manufacturer", exact: true});
  const header = dialog.locator('.ui-sheet-grid th[data-key="manufacturer"]');
  if (await show.isChecked()) await show.uncheck();
  assert.equal(await header.count(), 0);
  await show.check();
  assert.equal(await header.count(), 1, "showing a column adds it to the grid");
  const edge = panel.getByRole("separator", {name: "Columns panel width"});
  await edge.focus();
  await page.keyboard.press("ArrowLeft");
  const width = Math.round((await panel.boundingBox()).width);
  const fold = panel.locator(".bom-panel-fold");
  assert.equal(await fold.getAttribute("aria-expanded"), "true");
  await fold.click();
  assert.equal(await fold.getAttribute("aria-label"), "Hide columns panel".replace("Hide", "Show"));
  assert.ok((await panel.boundingBox()).width <= 25, "the collapsed panel is a slim rail");
  await closeBom(page);
  dialog = await openBom(page);
  assert.equal(await dialog.locator('.ui-sheet-grid th[data-key="manufacturer"]').count(), 1, "the shown column persists");
  assert.equal(await dialog.locator("aside#bom-columns.collapsed").count(), 1, "the collapsed state persists");
  await dialog.locator("aside#bom-columns").click({position: {x: 12, y: 200}});
  assert.equal(Math.round((await dialog.locator("aside#bom-columns").boundingBox()).width), width, "the width persists");
  await dialog.locator("aside#bom-columns").getByRole("checkbox", {name: "Show Manufacturer", exact: true}).uncheck();
  await closeBom(page);
  console.log("PASS BOM Columns side panel: shows a column, resizes, collapses to a rail and remembers all three");
}

async function differenceOrder(page) {
  const variantId = await page.evaluate(async () => {
    const h = WaffleNavHost, V = await WaffleLazy.need("WaffleVariants"), project = h.project();
    const parts = project.documents.find(doc => doc.kind === "schematic").items.filter(item => item.kind === "part");
    const c1 = parts.find(part => part.ref === "C1"), c2 = parts.find(part => part.ref === "C2");
    let variant;
    h.edit(() => {
      for (const part of parts) if (["R1", "C1", "R110"].includes(part.ref)) part.value += " changed";
      c2.link = "variant-only-capacitor";
      variant = V.create(project, {name:"Replace one difference"});
      V.setParts(project, variant.id, [V.keyOf(c1)], {alternate:{value:"Same comment on both"}});
      V.setParts(project, variant.id, [V.keyOf(c2)], {alternate:{value:"Schematic-only comment"}});
    });
    return variant.id;
  });
  const dialog = await openBom(page);
  const details = dialog.locator('details[data-k="differences"]');
  const entries = details.locator(".bom-mismatches button");
  await details.locator("summary").click();
  await entries.first().waitFor();
  assert.deepEqual(await entries.allTextContents(), ["C1", "R1", "R110"]);
  const variant = dialog.getByRole("combobox", {name:"Assembly variant"});
  await variant.selectOption(variantId);
  assert.equal(await details.evaluate(node => node.open), true);
  assert.deepEqual(await entries.allTextContents(), ["C2", "R1", "R110"], "a same-size replacement uses the new natural order");
  await variant.selectOption("");
  assert.deepEqual(await entries.allTextContents(), ["C1", "R1", "R110"]);
  await closeBom(page);
  await page.evaluate(() => WaffleNavHost.act("undo"));
  console.log("PASS BOM difference order refreshes when a variant replaces an entry without changing the count");
}

async function groupedEdits(page) {
  const variantId = await page.evaluate(async () => {
    const h = WaffleNavHost, V = await WaffleLazy.need("WaffleVariants"), project = h.project();
    let variant;
    h.edit(() => {
      for (const doc of project.documents) for (const part of doc.items) {
        if (/^bom-ui-[0-2]$/.test(part.link || "")) part.value = "BOM edit bank original";
      }
      variant = V.create(project, {name: "Bank of two"});
      V.setParts(project, variant.id, ["bom-ui-0"], {fitted: false});
    });
    return variant.id;
  });
  const dialog = await openBom(page);
  const search = dialog.getByRole("searchbox", {name: "Search BOM lines"});
  const row = dialog.locator("tr.bom-line");
  const cell = async key => row.locator('[data-c="' + await dialog.locator('th[data-key="' + key + '"]').evaluate(th => th.cellIndex - 1) + '"]');
  await search.fill("BOM edit bank original");
  assert.equal(await row.count(), 1);
  assert.equal(await (await cell("quantity")).textContent(), "3");
  await (await cell("comment")).click();
  await page.keyboard.press("F2");
  const editor = dialog.getByRole("textbox", {name: "Edit Comment"});
  await editor.fill("BOM edit bank revised");
  await editor.press("Enter");
  await dialog.locator(".bom-empty").waitFor();
  await search.fill("BOM edit bank revised");
  assert.equal(await (await cell("quantity")).textContent(), "3");

  const variant = dialog.getByRole("combobox", {name: "Assembly variant"});
  await variant.selectOption(variantId);
  assert.equal(await (await cell("quantity")).textContent(), "2");
  await dialog.getByRole("checkbox", {name: "Show DNP", exact: true}).check();
  await (await cell("dnp")).click();
  await page.keyboard.press("F2");
  await dialog.locator(".bom-empty").waitFor();
  await variant.selectOption("");
  assert.equal(await (await cell("quantity")).textContent(), "3");
  await closeBom(page);

  const state = () => page.evaluate(id => {
    const project = WaffleNavHost.project(), variant = WaffleVariants.find(project, id);
    const parts = project.documents.flatMap(doc => doc.items.filter(part => /^bom-ui-[0-2]$/.test(part.link || "")));
    return {values: parts.map(part => part.value), baseDnp: parts.some(part => part.dnp),
      variantDnp: Object.keys(variant.parts).filter(key => variant.parts[key].fitted === false).sort()};
  }, variantId);
  assert.deepEqual(await state(), {values: Array(6).fill("BOM edit bank revised"), baseDnp: false, variantDnp: ["bom-ui-0", "bom-ui-1", "bom-ui-2"]});
  await page.evaluate(() => WaffleNavHost.act("undo"));
  assert.deepEqual(await state(), {values: Array(6).fill("BOM edit bank revised"), baseDnp: false, variantDnp: ["bom-ui-0"]});
  await page.evaluate(() => WaffleNavHost.act("undo"));
  assert.deepEqual(await state(), {values: Array(6).fill("BOM edit bank original"), baseDnp: false, variantDnp: ["bom-ui-0"]});
  console.log("PASS BOM filtered grouped edits update search, preserve variant quantities and undo once per edit");
}

// Per-frame main-thread work while scrolling, from Chrome's own counters.
async function scrollBudget(page, lines, budget) {
  await bomProject(page, lines);
  await openBom(page);
  await page.evaluate(() => document.fonts.ready);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Performance.enable");
  const metrics = async () => Object.fromEntries((await cdp.send("Performance.getMetrics")).metrics.map(m => [m.name, m.value]));
  const frames = 120, a = await metrics();
  await page.evaluate(async frames => {
    const g = document.querySelector(".ui-sheet-wrap");
    let dir = 1;
    for (let i = 0; i < frames; i++) {
      await new Promise(r => requestAnimationFrame(r));
      if (g.scrollTop + g.clientHeight >= g.scrollHeight - 1) dir = -1; else if (g.scrollTop <= 0) dir = 1;
      g.scrollTop += dir * 37;
    }
    await new Promise(r => requestAnimationFrame(r));
  }, frames);
  const b = await metrics();
  await cdp.detach();
  const per = k => (b[k] - a[k]) * 1000 / frames;
  const work = per("ScriptDuration") + per("RecalcStyleDuration") + per("LayoutDuration"), layouts = (b.LayoutCount - a.LayoutCount) / frames;
  assert.ok(work < budget, `${lines} lines: ${work.toFixed(2)} ms of script, style and layout per scroll frame (budget ${budget} ms)`);
  if (lines <= 150) assert.ok(layouts < .1, `${lines} lines: scrolling a fully rendered BOM lays out nothing (${layouts.toFixed(2)} per frame)`);
  else assert.ok(layouts < .5, `${lines} lines: most scroll frames reuse the rendered window (${layouts.toFixed(2)} layouts per frame)`);
  await closeBom(page);
  console.log(`PASS BOM scroll ${lines} lines: ${work.toFixed(2)} ms work, ${layouts.toFixed(2)} layouts per frame`);
}

// The option list sits on its field: left edges within 1 px, 2 px below (or above when flipped).
async function dropdown(page, select, name) {
  await select.scrollIntoViewIfNeeded();
  await select.click();
  const list = page.locator(".ui-select-list");
  await list.waitFor();
  const g = await page.evaluate(() => {
    const s = WaffleSelectPopup.field().getBoundingClientRect(), l = WaffleSelectPopup.element().getBoundingClientRect();
    return {s: {left: s.left, top: s.top, bottom: s.bottom, width: s.width}, l: {left: l.left, top: l.top, bottom: l.bottom, width: l.width},
      side: WaffleSelectPopup.element().dataset.side, options: WaffleSelectPopup.element().querySelectorAll("[role=option]").length,
      inDialog: !!WaffleSelectPopup.element().closest("dialog")};
  });
  assert.ok(Math.abs(g.l.left - g.s.left) <= 1, `${name}: left edges align (${g.l.left} vs ${g.s.left})`);
  const gap = g.side === "top" ? g.s.top - g.l.bottom : g.l.top - g.s.bottom;
  assert.ok(Math.abs(gap - 2) <= 1, `${name}: 2 px from the field (${gap})`);
  assert.ok(g.l.width >= g.s.width - 1, `${name}: at least as wide as the field`);
  assert.ok(g.options > 0, `${name}: lists the options`);
  await page.keyboard.press("Escape");
  await list.waitFor({state: "detached"});
  return g;
}

async function dropdowns(page) {
  await bomProject(page, 40);
  // A choice typed straight after opening, before the optimiser's hints arrive, is still there after them.
  assert.equal(await page.evaluate(async () => {
    WaffleNavHost.act("bom");
    let field;
    while (!(field = document.querySelector("dialog.bom-dialog[open] .pc-in-mpn"))) await new Promise(resolve => setTimeout(resolve, 0));
    field.focus(); field.value = "TYPED-2";
    return "hintMs" in field.closest("dialog").dataset;
  }), false, "typed before the hints");
  let dialog = page.locator("dialog.bom-dialog[open]");
  // The asynchronous optimiser can populate a toolbar badge and move its fields.
  await page.locator("dialog.bom-dialog[open][data-hint-ms]").waitFor();
  const choice = dialog.getByRole("textbox", {name: "Manufacturer part number"});
  assert.deepEqual(await choice.evaluate(n => [n.value, document.activeElement === n]), ["TYPED-2", true], "late hints keep the typed choice and its focus");
  await dropdown(page, dialog.getByRole("combobox", {name: "BOM source"}), "BOM source");
  const format = dialog.getByRole("combobox", {name: "Export format"});
  await dropdown(page, format, "BOM export format");
  assert.equal(await dialog.isVisible(), true, "Escape closes the list, not the dialog");
  // Keyboard: Space opens, a key moves, Enter chooses and fires change.
  const was = await format.inputValue();
  await format.focus();
  await page.keyboard.press(" ");
  await page.locator(".ui-select-list").waitFor();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  assert.notEqual(await format.inputValue(), was, "choosing from the list changes the select");
  assert.equal(await format.evaluate(n => document.activeElement === n), true, "focus returns to the field");
  await format.selectOption(was);
  await closeBom(page);

  await page.evaluate(() => WaffleNavHost.act("annotate"));
  dialog = page.locator("dialog[open]").filter({has: page.getByRole("combobox", {name: "Matching options"})});
  await dialog.waitFor();
  await dropdown(page, dialog.locator("select:enabled").first(), "Annotate order");
  await page.evaluate(() => document.querySelector("dialog[open]")?.close());

  await page.evaluate(() => WaffleNavHost.act("output-jobs"));
  const release = page.getByRole("combobox", {name: "Job set"});
  await release.waitFor();
  await dropdown(page, release, "Release job set");
  await page.evaluate(() => { for (const d of document.querySelectorAll("dialog[open]")) d.close(); });

  await page.evaluate(async () => { await WaffleLazy.need("WafflePrefs"); WafflePrefs.open("keyboard"); });
  const preset = page.locator("#prf-key-preset");
  await preset.waitFor();
  await dropdown(page, preset, "Preferences keyboard preset");
  await page.evaluate(() => { for (const d of document.querySelectorAll("dialog[open]")) d.close(); });
  console.log("PASS select option lists align with their field in the BOM, Annotate, Release and Preferences");
}

// The arrow keys keep the chosen row whole, between the head with its filters and the grid's lower edge.
async function walkRows(page, wrap, name) {
  const ends = [];
  await wrap.evaluate(n => n.focus({preventScroll: true}));
  for (const key of ["ArrowDown", "ArrowUp"]) for (let was = null; ;) {
    await page.keyboard.press(key);
    const at = await wrap.evaluate(n => {
      const row = n.querySelector("td:is(.active,.cell-active),tr.lib-ws-row[aria-selected=true]")?.closest("tr"), box = n.getBoundingClientRect(), r = row?.getBoundingClientRect();
      return row && {r: Number(row.dataset.r), scrolls: n.scrollHeight > n.clientHeight,
        above: n.querySelector("thead").getBoundingClientRect().bottom - r.top, below: r.bottom - box.top - n.clientTop - n.clientHeight};
    });
    assert.ok(at?.scrolls, name + ": the grid scrolls and has a chosen row");
    assert.ok(at.above < 1 && at.below < 1, name + ": " + key + " leaves row " + at.r + " partly hidden: " + JSON.stringify(at));
    if (at.r === was) { ends.push(at.r); break; }
    was = at.r;
  }
  assert.ok(ends[1] < 2 && ends[0] > ends[1] + 1, name + ": the keys walk the whole grid " + ends);
}

async function gridLayout(browser, url = appUrl, evidence) {
  const results = {};
  for (const mode of ["light", "dark", "touch"]) {
    for (const order of [["bom", "constraints"], ["constraints", "bom"]]) {
      const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce", hasTouch: mode === "touch"});
      page.setDefaultTimeout(8000);
      try {
        await page.goto(url);
        await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
        await page.waitForFunction(() => WaffleNavHost.project().name === "Sensor interface" &&
          WaffleNavHost.doc().kind === "pcb" && !document.querySelector("dialog.sp-dialog[open]"));
        await page.evaluate(mode => WaffleTheme.set({preset: mode === "dark" ? "dark" : "light", density: mode === "touch" ? "comfortable" : "default"}), mode);
        // WaffleTheme.set cross-fades even with reduced motion: measure once the fade has ended.
        await page.waitForFunction(() => !document.documentElement.hasAttribute("data-theme-fading"));
        assert.equal(await page.evaluate(() => matchMedia("(any-pointer:coarse)").matches), mode === "touch");
        const key = mode + "-" + order[0], grids = {};
        for (const feature of order) {
          await page.evaluate(feature => WaffleNavHost.act(feature), feature);
          const prefix = feature === "bom" ? "bom" : "cm";
          // The BOM is a dialog; the Constraint manager a tool in the bottom dock.
          const dialog = page.locator(prefix === "bom" ? "dialog.bom-dialog[open]" : ".cm-tool");
          await dialog.locator(".ui-sheet-sort").first().waitFor();
          if (feature === "bom") await page.locator("dialog.bom-dialog[open][data-hint-ms]").waitFor();
          grids[feature] = await dialog.evaluate((d, prefix) => {
            const watch = {
              dialog: ".", body: ".ui-sheet-body", wrap: ".ui-sheet-wrap:not([hidden])",
              sort: ".ui-sheet-sort", resize: ".ui-sheet-resize",
              filterCell: ".ui-sheet-filter-row th", filter: ".ui-sheet-filter",
              rowCell: ".ui-sheet-grid tbody tr:not(.ui-sheet-spacer) td:nth-child(3)",
              search: prefix === "bom" ? 'input[aria-label="Search BOM lines"]' : ".cm-search"
            };
            if (prefix === "bom") Object.assign(watch, {
              panel: ".bom-columns", panelHead: ".bom-panel-head", panelFold: ".bom-panel-fold",
              panelEdge: ".bom-panel-edge", column: ".bom-column", source: 'select[aria-label="BOM source"]',
              dnp: ".ui-checkbox-row:has(#bom-show-dnp)", export: 'select[aria-label="Export format"]'
            });
            const at = d.getBoundingClientRect();
            const box = Object.fromEntries(Object.entries(watch).map(([name, selector]) => {
              const n = name === "dialog" ? d : d.querySelector(selector);
              const r = n.getBoundingClientRect(), c = getComputedStyle(n);
              return [name, {x: name === "dialog" ? r.x : r.x - at.x, y: name === "dialog" ? r.y : r.y - at.y,
                width: r.width, height: r.height, top: c.top,
                background: c.backgroundColor, color: c.color, cursor: c.cursor, radius: c.borderRadius, padding: c.padding,
                border: c.borderBottomWidth, position: c.position, font: c.fontSize, overflow: c.overflowX}];
            }));
            return box;
          }, prefix);
          const box = grids[feature];
          if (evidence) await dialog.screenshot({path: path.join(evidence, key + "-" + feature + ".png"), animations: "disabled"});
          const wrap = dialog.locator(".ui-sheet-wrap:not([hidden])");
          const shadows = await wrap.evaluate(n => {
            n.focus({preventScroll: true});
            return {shadow: getComputedStyle(n).boxShadow, outline: getComputedStyle(n).outlineStyle};
          });
          await page.keyboard.press("Tab");
          const keyboardShadow = await wrap.evaluate(n => {
            n.focus({preventScroll: true});
            return getComputedStyle(n).boxShadow;
          });
          assert.equal(box.sort.cursor, "default", feature + " sortable headings keep the arrow cursor");
          assert.equal(box.resize.cursor, "col-resize", feature + " resize handles keep the resize cursor");
          assert.equal(box.filterCell.position, "sticky", feature + " filters remain sticky");
          assert.equal(box.wrap.overflow, "auto", feature + " grid remains scrollable");
          assert.deepEqual(shadows, {shadow: "none", outline: "none"}, feature + " programmatic focus has no ring");
          assert.match(keyboardShadow, /1px inset/, feature + " keyboard focus retains the one-pixel ring");
          if (feature === "bom") {
            assert.equal(box.column.cursor, "default", "BOM column rows keep the arrow cursor");
            assert.equal(box.panelEdge.cursor, "col-resize", "BOM Columns panel retains its resize handle");
            assert.equal(box.panel.width, 272, "BOM Columns panel keeps its default width");
            if (evidence) {
              await dialog.getByRole("button", {name: "Hide columns panel"}).click();
              await dialog.locator(".bom-columns.collapsed").waitFor();
              await page.mouse.move(0, 0);
              await dialog.screenshot({path: path.join(evidence, key + "-bom-collapsed.png"), animations: "disabled"});
            }
          }
          await page.setViewportSize({width: 1440, height: 560});
          await walkRows(page, wrap, mode + " " + feature);
          await page.setViewportSize({width: 1440, height: 900});
          await page.mouse.click(5, 5);
          await dialog.evaluate(d => d.close());
          await dialog.waitFor({state: "detached"});
        }
        const links = await page.locator('link[rel="stylesheet"]').evaluateAll(nodes => nodes.map(n => n.getAttribute("href")));
        const sheets = {bom:"packages/bom/bom.css", constraints:"packages/drc/constraints.css"};
        assert.deepEqual(links.filter(href => Object.values(sheets).includes(href)), order.map(feature => sheets[feature]));
        assert.ok(links.filter(href => href === "shell/ui/spreadsheet.css").length <= 1);
        // One part, one look in every host: a dialog and a tool paint the same head, however it is opened.
        const face = ({height, background, color, radius, padding, font}) => ({height, background, color, radius, padding, font});
        for (const part of ["sort", "rowCell"]) assert.deepEqual(face(grids.constraints[part]), face(grids.bom[part]), mode + " " + part + " is the same in both grids");
        // The Parameter manager's grid of fields has the same head and rows, from edge to edge.
        await page.evaluate(() => WaffleNavHost.act("sch-parameter-manager"));
        const manager = page.locator("dialog.pm-dialog[open]");
        await manager.locator("tr[data-r]").nth(1).waitFor();
        assert.deepEqual(await manager.evaluate(d => {
          const wrap = d.querySelector(".ui-sheet-wrap"), row = wrap.querySelector("tr[data-r]"), text = row.querySelector("td:nth-child(2)"), field = row.querySelector("td > input:not([type=checkbox])");
          return {head: wrap.querySelector("th").getBoundingClientRect().height - 1, row: row.getBoundingClientRect().height, padding: getComputedStyle(text).padding,
            inset: field.getBoundingClientRect().x + 1 + parseFloat(getComputedStyle(field).paddingLeft) - field.parentNode.getBoundingClientRect().x, edge: wrap.getBoundingClientRect().x - d.getBoundingClientRect().x};
        }), {head: grids.bom.sort.height, row: grids.bom.rowCell.height, padding: grids.bom.rowCell.padding, inset: 8, edge: 1}, mode + " Parameter manager keeps the grids' density");
        await manager.evaluate(d => d.close());
        // The Library tab's table has rows of two kinds, the groups and their parts.
        await page.setViewportSize({width: 1440, height: 560});
        await page.evaluate(() => {
          const {library} = WaffleNavHost.project();
          for (let i = 0; i < 40; i++) library.push({...Waffle.clone(library[0]), id: "walk" + i, name: "Walk " + i});
          WaffleNavHost.act("library-workspace");
        });
        const parts = page.locator(".lib-ws-table-wrap");
        await parts.locator("tr.lib-ws-row").nth(9).waitFor();
        await walkRows(page, parts, mode + " library");
        results[key] = grids;
      } finally { await page.close(); }
    }
    assert.deepEqual(results[mode + "-bom"], results[mode + "-constraints"], mode + " grid styles and geometry match in both opening orders");
  }
  return results;
}

module.exports = async function bomUI(browser) {
  const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("dialog", d => d.dismiss());
  page.setDefaultTimeout(8000);
  try {
    await page.goto(appUrl);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.waitForFunction(() => !WaffleStartPage.isOpen() && WaffleNavHost.project().name === "Sensor interface");
    await page.evaluate(() => { try { localStorage.removeItem("atrium-bom-v1"); } catch {} });
    await bomProject(page, 200);
    await dnp(page);
    await delayedReports(page);
    await columnsPanel(page);
    await differenceOrder(page);
    await groupedEdits(page);
    await scrollBudget(page, 60, 8);
    await scrollBudget(page, 1000, 8);
    await dropdowns(page);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
  await gridLayout(browser);
  console.log("PASS BOM and Constraint Manager geometry, cursors and keyboard focus in both opening orders (light, dark, touch)");
};

if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  (async () => {
    const browser = await chromium.launch({channel: "chrome", headless: true});
    try {
      if (!process.env.BOM_STYLE_EVIDENCE) return await module.exports(browser);
      const output = path.resolve(process.env.BOM_STYLE_EVIDENCE);
      for (const [name, dir] of [["beta", process.env.BOM_STYLE_REFERENCE], ["merged", root]]) {
        if (!dir) continue;
        const evidence = path.join(output, name);
        await fs.mkdir(evidence, {recursive: true});
        const results = await gridLayout(browser, pathToFileURL(path.join(dir, "app", "index.html")).href, evidence);
        await fs.writeFile(path.join(evidence, "geometry.json"), JSON.stringify(results, null, 2) + "\n");
      }
    } finally { await browser.close(); }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
