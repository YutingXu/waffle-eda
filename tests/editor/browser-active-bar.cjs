"use strict";
// The customisable Active Bar (docs/design/customisable-bars.md) in the editor:
//   - an uncustomised bar is the static markup and loads nothing; a stored bar equal to the default
//     draws identical markup, and the drawing path keeps the markup's DOM;
//   - Preferences › Toolbars adds, removes, reorders (keyboard, mouse, touch), groups, separates and resets;
//   - sticky flyouts survive a reload and a kind switch; overflow moves tools into "⋯" at the narrowest window;
//   - an extension's Active Bar button, macros with and without parameters, the notebook's Widgets
//     flyout (with an extension widget, and the notebook switched off under it), GND and VDD;
//   - settings export and import carry the bar; the tutorial still finds its tools.
//   - review fixes: an overflowed group keeps its commands in More tools, which opens from the keyboard;
//     icon loads draw the current kind; an extension button can be a group's face; remembered faces
//     follow their group, settings import and Reset All; conditional extension buttons; no idle writes;
//     menus and Preferences stay inside small windows; redraws keep focus, expansion and tool state.
// Optional: --shots DIR writes the owner's screenshots (light, dark, touch); --only NAME,… runs those sections.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const URL = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;
const shotsAt = process.argv.indexOf("--shots"), SHOTS = shotsAt > 0 ? path.resolve(process.argv[shotsAt + 1]) : null;
const onlyAt = process.argv.indexOf("--only"), ONLY = onlyAt > 0 ? new Set(process.argv[onlyAt + 1].split(",")) : null;
const wait = ms => new Promise(r => setTimeout(r, ms));

// A fresh profile per page, filled from an empty page beside the editor; reloads keep what the page stored. Not from an
// init script: on a busy machine Chrome shows one that runs in a reloading file:// page an empty localStorage, and the
// whole document keeps it.
const EMPTY = URL.replace("index.html", "empty-for-test.html");
async function seed(page, values) {
  await page.route(EMPTY, route => route.fulfill({contentType:"text/html", body:"<!doctype html>"}));
  await page.goto(EMPTY);
  await page.evaluate(values => localStorage.setItem("atrium.prefs", JSON.stringify({format:"atrium-prefs", version:1, values})), values);
}
async function open(browser, {viewport = {width:1440, height:900}, colorScheme = "light", hasTouch = false, isMobile = false, prefs = {}} = {}) {
  const page = await browser.newPage({viewport, colorScheme, hasTouch, isMobile, reducedMotion:"reduce"});
  await seed(page, {"general.efficiency":"always", "general.startPage":"always", ...prefs});
  await page.goto(URL);
  await demo(page);
  return page;
}
// The demo project: a schematic and a board.
async function demo(page) {
  await page.waitForFunction(() => document.querySelector("dialog[open] [data-start-action=demo]") || globalThis.WaffleNavHost?.project?.()?.documents?.length > 1, null, {timeout:30000});
  // The start page may still be wiring its buttons: press Try the demo until the demo opens.
  await page.waitForFunction(() => {
    if (globalThis.WaffleNavHost?.project?.()?.documents?.some(d => d.kind === "pcb") && !document.querySelector("dialog.sp-dialog[open]")) return true;
    const now = Date.now();
    if (!(globalThis.__demoAt > now - 1500)) { globalThis.__demoAt = now; document.querySelector("dialog[open] [data-start-action=demo]")?.click(); }
    return false;
  }, null, {timeout:45000});
  await kind(page, "schematic");
}
const kind = (page, k) => page.evaluate(async k => {
  const H = WaffleNavHost, d = H.project().documents.find(x => x.kind === k);
  if (H.doc().id !== d.id) await H.selectDocument(d.id);
  await new Promise(r => setTimeout(r, 300));
  return document.body.dataset.kind;
}, k);
// The bar as a user sees it: visible children, a power key for power ports, "|" for separators.
const visible = page => page.evaluate(() => [...document.getElementById("tools").children].filter(n => n.getClientRects().length)
  .map(n => n.dataset.powerNet ? "power:" + n.dataset.powerNet : n.dataset.command || n.dataset.action || (n.classList.contains("tool-divider") ? "|" : n.dataset.toolGroup)));
const settle = page => page.evaluate(() => new Promise(r => requestAnimationFrame(() => setTimeout(r, 120))));

async function contract(browser) {
  const page = await open(browser);
  try {
    // No stored bar: the static markup, and nothing loaded for it.
    assert.equal(await page.evaluate(() => !!globalThis.WaffleBars), false, "an uncustomised bar loads no bar code at a normal width");
    const sch = await visible(page);
    assert.deepEqual(sch, ["select", "pan", "|", "library", "route", "junction", "label", "power:GND", "power:VDD", "insert-palette", "|", "measure", "comment-mode"],
      "the default schematic bar adds GND, VDD and Widgets");
    const r = await page.evaluate(async () => {
      const bar = document.getElementById("tools"), k = document.body.dataset.kind, A = bar.innerHTML;
      const vis = () => [...bar.children].filter(n => n.getClientRects().length).map(n => n.outerHTML);
      const before = vis();
      await WaffleLazy.need("WaffleActiveBarMenu");
      const B = WaffleBars;
      B.render(); const drawn = bar.innerHTML;
      B.setList(k, B.defaultList(k)); await new Promise(r => setTimeout(r, 50));
      const stored = WafflePrefs.get("workbench.bars") ?? null, same = bar.innerHTML;
      B.render(k, B.defaultList(k)); const custom = vis();
      B.render(); const back = bar.innerHTML;
      // Malformed stored values draw the default and never throw.
      const bad = [];
      for (const v of [3, "x", [], {version:9, active:{schematic:["pan"]}}, {active:{schematic:"pan"}}, {version:1, active:{schematic:[null, {}, 7]}}]) {
        WafflePref.set("workbench.bars", v); B.render(); bad.push(vis().length);
      }
      WafflePrefs.reset(["workbench.bars"]); B.render();
      const now = [...bar.children].map(n => n.outerHTML), was = new DOMParser().parseFromString("<div>" + A + "</div>", "text/html").body.firstChild;
      const diff = [...was.children].map(n => n.outerHTML).map((h, i) => h === now[i] ? null : [h.slice(0, 300), now[i]?.slice(0, 300)]).filter(Boolean)[0];
      return {diff, redrawn:drawn === A, equal:same === A, stored, custom:JSON.stringify(custom) === JSON.stringify(before), back:back === A, bad, last:bar.innerHTML === A};
    });
    const {bad, diff, ...rest} = r;
    if (!rest.last) console.log("first difference:", diff);
    assert.deepEqual(rest, {redrawn:true, equal:true, stored:null, custom:true, back:true, last:true}, "rendering contract");
    assert.equal(bad.slice(0, 5).every(n => n === sch.length), true, "malformed values draw the default");
    assert.equal(bad[5], 0, "a list of only junk draws an empty bar, without an error");
    // Board: the markup's PCB buttons, no power ports.
    await kind(page, "pcb");
    assert.deepEqual(await visible(page), ["select", "pan", "|", "library", "route", "via", "polygon-pour", "label", "|", "measure", "comment-mode"]);
    // The tutorial's bar highlights still resolve.
    assert.equal(await page.evaluate(() => ["library", "route"].every(a => document.querySelector('#tools [data-action="' + a + '"]')?.getClientRects().length)), true);
    assert.deepEqual(page.errors || [], []);
    console.log("PASS rendering contract: the default bar is the markup; a stored default draws it unchanged");
  } finally { await page.close(); }
}

async function toolbarsPage(browser) {
  const page = await open(browser);
  try {
    await page.evaluate(() => WaffleNavHost.act("customise-active-bar"));
    await page.waitForFunction(() => document.querySelector(".prf-page [role=tree] .ui-row"), null, {timeout:15000});
    const rows = () => page.evaluate(() => [...document.querySelectorAll(".prf-page [role=tree] > .ui-row .ui-row-title")].map(n => n.textContent));
    const stored = () => page.evaluate(() => WafflePrefs.get("workbench.bars")?.active?.schematic ?? null);
    const press = (title, key, mods = {}) => page.evaluate(({title, key, mods}) => {
      const r = [...document.querySelectorAll(".prf-page [role=tree] > .ui-row")].find(x => x.querySelector(".ui-row-title").textContent === title);
      r.focus(); r.dispatchEvent(new KeyboardEvent("keydown", {key, bubbles:true, ...mods}));
    }, {title, key, mods});
    const first = await rows();
    assert.deepEqual(first.slice(0, 3), ["Select tool", "Pan tool", "Separator"]);
    // Drawing: only the tools drawings show.
    await page.evaluate(() => [...document.querySelectorAll(".prf-page .ui-segment")].find(b => b.textContent === "Drawing").click());
    await settle(page);
    assert.deepEqual(await rows(), ["Select tool", "Pan tool", "Separator", "Drawing view…", "Linear dimension", "Note callout", "Table…", "Text", "Line", "Separator", "Annotate mode"]);
    await page.evaluate(() => [...document.querySelectorAll(".prf-page .ui-segment")].find(b => b.textContent === "Schematic").click());
    await settle(page);
    // Keyboard: Alt+↑ moves Pan above Select, and focus stays on it.
    await press("Pan tool", "ArrowUp", {altKey:true}); await settle(page);
    assert.deepEqual((await stored()).slice(0, 2), ["pan", "select"]);
    assert.equal(await page.evaluate(() => document.activeElement.querySelector(".ui-row-title")?.textContent), "Pan tool");
    assert.deepEqual((await visible(page)).slice(0, 2), ["pan", "select"], "the real bar follows at once");
    // Delete removes the focused button.
    await press("Place junction", "Delete"); await settle(page);
    assert.equal((await stored()).includes("junction"), false);
    // The row menu moves too (touch and screen-reader users): Move Down, then Move Up.
    const menuMove = (title, label) => page.evaluate(async ({title, label}) => {
      const r = [...document.querySelectorAll(".prf-page [role=tree] > .ui-row")].find(x => x.querySelector(".ui-row-title").textContent === title);
      r.querySelector('[aria-label^="More actions"]').click();
      for (let i = 0; i < 40 && ![...document.querySelectorAll(".nav-menu [role=menuitem]")].some(b => b.textContent.startsWith(label)); i++) await new Promise(r => setTimeout(r, 50));
      [...document.querySelectorAll(".nav-menu [role=menuitem]")].find(b => b.textContent.startsWith(label)).click();
      await new Promise(r => setTimeout(r, 100));
    }, {title, label});
    await menuMove("Pan tool", "Move down");
    assert.deepEqual((await stored()).slice(0, 2), ["select", "pan"]);
    await menuMove("Pan tool", "Move up");
    assert.deepEqual((await stored()).slice(0, 2), ["pan", "select"]);
    // Search adds a command; a separator joins the end.
    await page.evaluate(() => { const s = document.querySelector(".prf-page input[type=search]"); s.value = "zoom in"; s.dispatchEvent(new Event("input", {bubbles:true})); });
    await page.waitForFunction(() => [...document.querySelectorAll(".prf-page .ui-list:not([role=tree]) .ui-row")].length);
    await page.evaluate(() => [...document.querySelectorAll(".prf-page .ui-list:not([role=tree]) .ui-row")].find(r => /Zoom in/i.test(r.textContent)).click());
    await page.evaluate(() => [...document.querySelectorAll(".prf-page button")].find(b => b.textContent === "Add separator").click());
    await settle(page);
    assert.deepEqual((await stored()).slice(-2), ["zoom-in", "|"]);
    // Mouse: drag Zoom in by its handle above Pan.
    const box = await page.evaluate(() => {
      const row = t => [...document.querySelectorAll(".prf-page [role=tree] > .ui-row")].find(x => x.querySelector(".ui-row-title").textContent === t);
      const h = row("Zoom in").querySelector(".ui-drag-handle").getBoundingClientRect(), p = row("Pan tool").getBoundingClientRect();
      return {x:h.x + h.width / 2, y:h.y + h.height / 2, to:p.y + 2};
    });
    await page.mouse.move(box.x, box.y); await page.mouse.down();
    await page.mouse.move(box.x, box.to, {steps:8}); await page.mouse.up(); await settle(page);
    assert.deepEqual((await stored()).slice(0, 2), ["zoom-in", "pan"], "a mouse drag on the handle reorders");
    // Touch: the same handle with a finger (pointer events from a touch screen).
    await page.evaluate(async () => {
      const row = t => [...document.querySelectorAll(".prf-page [role=tree] > .ui-row")].find(x => x.querySelector(".ui-row-title").textContent === t);
      const h = row("Zoom in").querySelector(".ui-drag-handle"), from = h.getBoundingClientRect(), to = row("Select tool").getBoundingClientRect();
      const ev = (type, y) => h.dispatchEvent(new PointerEvent(type, {bubbles:true, pointerId:7, pointerType:"touch", isPrimary:true, button:0, buttons:type === "pointerup" ? 0 : 1, clientX:from.x + 4, clientY:y}));
      ev("pointerdown", from.y + 4);
      for (let i = 1; i <= 6; i++) ev("pointermove", from.y + (to.y + to.height - 2 - from.y) * i / 6);
      ev("pointerup", to.y + to.height - 2);
    });
    await settle(page);
    assert.deepEqual((await stored()).slice(0, 3), ["pan", "select", "zoom-in"], "a touch drag on the handle reorders");
    // Group: Annotate goes into Measure's flyout through the row's menu (the touch path for grouping).
    await page.evaluate(() => {
      const r = [...document.querySelectorAll(".prf-page [role=tree] > .ui-row")].find(x => x.querySelector(".ui-row-title").textContent === "Annotate mode");
      r.querySelector('[aria-label^="More actions"]').click();
    });
    await page.waitForFunction(() => [...document.querySelectorAll(".nav-menu [role=menuitem]")].some(b => /flyout of previous/.test(b.textContent)));
    await page.evaluate(() => [...document.querySelectorAll(".nav-menu [role=menuitem]")].find(b => /flyout of previous/.test(b.textContent)).click());
    await settle(page);
    const group = (await stored()).find(x => typeof x === "object");
    assert.deepEqual(group, {face:"measure", more:["measure", "goto-location", "goto-object", "comment-mode"]});
    assert.equal(await page.evaluate(() => document.querySelector('#tools [data-action="measure"]').dataset.toolGroup.startsWith("bar-")), true);
    const fly = await page.evaluate(async () => {
      WaffleActiveBar.open(document.querySelector('#tools [data-action="measure"]'));
      await new Promise(r => setTimeout(r, 300));
      const out = [...document.querySelectorAll("#active-bar-flyout [role=menuitem]")].map(b => b.getAttribute("aria-label"));
      WaffleActiveBar.close(false); return out;
    });
    assert.equal(fly.length, 4, "the user's flyout: " + fly.join(", "));
    // Limits: the 25th button is refused with a reason.
    const full = await page.evaluate(async () => {
      const k = "schematic", list = WaffleBars.effective(k);
      while (list.length < WaffleBars.LIMITS.bar) list.push("|");
      WaffleBars.setList(k, list); await new Promise(r => setTimeout(r, 100));
      [...document.querySelectorAll(".prf-page button")].find(b => b.textContent === "Add separator").click();
      return {count:WafflePrefs.get("workbench.bars").active.schematic.length, status:document.querySelector(".prf-page [role=status]")?.textContent};
    });
    assert.equal(full.count, 24); assert.match(full.status, /at most 24/);
    // Reset puts this kind back with its faces; Restore defaults clears every bar and the remembered faces.
    await page.evaluate(() => [...document.querySelectorAll(".prf-page button")].find(b => b.textContent === "Reset").click());
    await settle(page);
    assert.equal(await stored(), null);
    // A sticky face chosen from Select's flyout, with a customised board bar.
    const chooseFace = () => page.evaluate(async () => {
      WaffleActiveBar.open(document.querySelector('#tools [data-action="select"]'));
      for (let i = 0; i < 40 && !document.querySelector("#active-bar-flyout [role=menuitem]"); i++) await new Promise(r => setTimeout(r, 50));
      [...document.querySelectorAll("#active-bar-flyout [role=menuitem]")].find(b => b.getAttribute("aria-label") === "Pan").click();
      await new Promise(r => setTimeout(r, 100));
    });
    // An uncustomised bar with a face: Restore defaults clears it at once.
    await chooseFace();
    assert.deepEqual(await page.evaluate(() => [WafflePrefs.get("workbench.bars") ?? null, WafflePref.get("workbench.barFaces") ?? null]), [null, {schematic:{select:"pan"}}]);
    const restore = async () => {
      await page.evaluate(() => [...document.querySelectorAll(".prf-page button")].find(b => /Restore defaults/.test(b.textContent)).click());
      await page.waitForFunction(() => [...document.querySelectorAll("dialog[open] button")].some(b => b.textContent === "Restore defaults"));
      await page.evaluate(() => [...document.querySelectorAll("dialog[open] button")].find(b => b.textContent === "Restore defaults").click());
      await settle(page);
    };
    await restore();
    assert.deepEqual(await page.evaluate(() => [WafflePref.get("workbench.barFaces") ?? null, document.querySelector('#tools > [data-action]').dataset.action]), [null, "select"],
      "Restore defaults clears a face on an uncustomised bar at once");
    // A kind's Reset clears that kind's faces only.
    await chooseFace();
    await page.evaluate(() => WafflePref.set("workbench.barFaces", {...WafflePref.get("workbench.barFaces"), pcb:{select:"pan"}}));
    await page.evaluate(() => [...document.querySelectorAll(".prf-page button")].find(b => b.textContent === "Reset").click());
    await settle(page);
    assert.deepEqual(await page.evaluate(() => WafflePref.get("workbench.barFaces") ?? null), {pcb:{select:"pan"}}, "a kind's Reset clears only that kind's faces");
    await page.evaluate(() => WaffleBars.setList("pcb", ["select", "via"]));
    await chooseFace();
    // An edit that brings the last customised kind back to the default removes the preference too; it
    // keeps the faces, as a kind's Reset keeps the other kinds' faces.
    await page.evaluate(() => WaffleBars.setList("pcb", WaffleBars.defaultList("pcb")));
    await settle(page);
    assert.deepEqual(await page.evaluate(() => [WafflePrefs.get("workbench.bars") ?? null, (WafflePref.get("workbench.barFaces") ?? null)]), [null, {pcb:{select:"pan"}, schematic:{select:"pan"}}],
      "an edit back to the default keeps the remembered faces");
    await page.evaluate(() => WaffleBars.setList("pcb", ["select", "via"]));
    assert.equal((await visible(page))[0], "pan");
    await restore();
    assert.deepEqual(await page.evaluate(() => [WafflePrefs.get("workbench.bars") ?? null, (WafflePref.get("workbench.barFaces") ?? null)]), [null, null],
      "Restore defaults clears the bars and the remembered faces");
    assert.equal((await visible(page))[0], "select", "the face is the default at once");
    // The list removed mid-drag (its dialog closed under a lifted row): the drag ends without a move and
    // leaves no lifted row, no drop line and no listener on the document or the window.
    const cdp = await page.context().newCDPSession(page);
    const listeners = async () => {
      const out = {};
      for (const target of ["document", "window"]) {
        const {result} = await cdp.send("Runtime.evaluate", {expression:target});
        for (const l of (await cdp.send("DOMDebugger.getEventListeners", {objectId:result.objectId})).listeners)
          if (["keydown", "pointerup", "pointercancel", "lostpointercapture", "pointermove"].includes(l.type)) out[target + ":" + l.type] = (out[target + ":" + l.type] || 0) + 1;
      }
      return out;
    };
    const before = await listeners(), order = await stored();
    const grip = await page.evaluate(() => {
      const row = [...document.querySelectorAll(".prf-page [role=tree] > .ui-row")].find(x => x.querySelector(".ui-row-title").textContent === "Pan tool");
      const h = row.querySelector(".ui-drag-handle").getBoundingClientRect(), to = row.parentElement.lastElementChild.getBoundingClientRect();
      return {x:h.x + h.width / 2, y:h.y + h.height / 2, to:to.y + to.height - 2};
    });
    await page.mouse.move(grip.x, grip.y); await page.mouse.down();
    await page.mouse.move(grip.x, grip.to, {steps:6});
    const lifted = await page.evaluate(() => { globalThis.__list = document.querySelector(".prf-page [role=tree]"); return !!__list.querySelector(".ui-drag-lift"); });
    await page.evaluate(() => { __list.remove(); WafflePrefs.close(); });
    await page.mouse.move(grip.x + 200, grip.to + 40, {steps:3}); await page.mouse.up(); await settle(page);
    const after = await page.evaluate(() => [!!__list.querySelector(".ui-drag-lift"), !!__list.querySelector(".ui-drop-line"), !!document.querySelector(".ui-drag-lift,.ui-drop-line")]);
    assert.equal(lifted, true, "the row is lifted while it is dragged");
    assert.deepEqual(after, [false, false, false], "no lifted row or drop line is left");
    assert.deepEqual(await listeners(), before, "no drag listener is left on the document or the window");
    assert.deepEqual(await stored(), order, "a drag that did not end in a release moves nothing");
    console.log("PASS Toolbars page: add, remove, reorder by keyboard, mouse and touch, group, separator, limits, reset, restore");
  } finally { await page.close(); }
}

async function sticky(browser) {
  const page = await open(browser);
  try {
    // Choosing Move object from Select's flyout makes it the face; a click then runs it.
    const chosen = await page.evaluate(async () => {
      const b = document.querySelector('#tools [data-action="select"]');
      b.focus(); b.dispatchEvent(new KeyboardEvent("keydown", {key:"ArrowDown", bubbles:true}));
      await new Promise(r => setTimeout(r, 400));
      [...document.querySelectorAll("#active-bar-flyout [role=menuitem]")].find(x => x.getAttribute("aria-label") === "Move object").click();
      await new Promise(r => setTimeout(r, 200));
      return {tool:WaffleNavHost.tool(), faces:(WafflePref.get("workbench.barFaces") ?? null)};
    });
    assert.equal(chosen.tool, "move-object");
    assert.deepEqual(chosen.faces, {schematic:{select:"move-object"}}, "view state, not an edit to the stored bar");
    assert.equal(await page.evaluate(() => WafflePrefs.get("workbench.bars") ?? null), null);
    assert.deepEqual((await visible(page)).slice(0, 2), ["move-object", "pan"]);
    // It survives a reload: the bar waits hidden until it is drawn with the face (no flash of Select).
    await page.reload();
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.()?.documents?.length && document.getElementById("tools"));
    await demo(page);
    assert.deepEqual((await visible(page)).slice(0, 2), ["move-object", "pan"]);
    assert.equal(await page.evaluate(() => document.getElementById("tools").hasAttribute("data-pending")), false);
    // Per kind: the board keeps Select; back on the sheet the face returns.
    await kind(page, "pcb");
    assert.equal((await visible(page))[0], "select");
    await kind(page, "schematic");
    assert.equal((await visible(page))[0], "move-object");
    // Choosing the button's own tool again forgets the face.
    await page.evaluate(async () => {
      const b = document.querySelector('#tools [data-action="move-object"]');
      WaffleActiveBar.open(b); await new Promise(r => setTimeout(r, 300));
      [...document.querySelectorAll("#active-bar-flyout [role=menuitem]")].find(x => x.getAttribute("aria-label") === "Select").click();
      await new Promise(r => setTimeout(r, 100));
    });
    assert.equal(await page.evaluate(() => (WafflePref.get("workbench.barFaces") ?? null)), null);
    console.log("PASS sticky flyouts: the choice is the face per kind, survives a reload, and is view state");
  } finally { await page.close(); }
}

async function overflow(browser) {
  // The macOS host's narrowest window (native/macos/main.swift minSize).
  const page = await open(browser, {viewport:{width:770, height:600}});
  try {
    const def = await page.evaluate(() => [!!document.querySelector("#tools [data-tool-group=overflow]"), document.getElementById("tools").scrollWidth <= document.getElementById("tools").clientWidth + 1]);
    assert.deepEqual(def, [false, true], "the default schematic bar, with GND and VDD, fits the narrowest window");
    const r = await page.evaluate(async () => {
      await WaffleLazy.need("WaffleActiveBarMenu");
      WaffleBars.setList("schematic", [...WaffleBars.defaultList("schematic"), "|", "fit", "zoom-in", "zoom-out", "undo", "redo", "sch-port", "sch-text", "grid"]);
      await new Promise(r => setTimeout(r, 300));
      const bar = document.getElementById("tools"), more = bar.querySelector("[data-tool-group=overflow]");
      const hidden = [...bar.querySelectorAll("[data-overflow]")].filter(n => !n.classList.contains("tool-divider")).map(n => n.dataset.action);
      more.click(); await new Promise(r => setTimeout(r, 300));
      const rows = [...document.querySelectorAll("#active-bar-flyout [role=menuitem]")].map(b => b.getAttribute("aria-label"));
      // The last tool (Toggle Visible Grid) runs from the flyout.
      const grid = () => document.querySelector('.menubar [data-action="grid"][role=menuitemcheckbox]').getAttribute("aria-checked");
      const was = grid();
      [...document.querySelectorAll("#active-bar-flyout [role=menuitem]")].at(-1).click();
      await new Promise(r => setTimeout(r, 300));
      return {hidden, rows, fits:bar.scrollWidth <= bar.clientWidth + 1, zoomed:grid() !== was, last:bar.lastElementChild === more};
    });
    assert.ok(r.hidden.length >= 2 && r.hidden.includes("grid"), "trailing tools move out: " + r.hidden);
    assert.equal(r.rows.length, r.hidden.length);
    assert.deepEqual([r.fits, r.zoomed, r.last], [true, true, true]);
    console.log("PASS overflow: trailing tools move into the ⋯ flyout and run from there");
  } finally { await page.close(); }
}

async function icons(browser) {
  const page = await open(browser);
  try {
    const r = await page.evaluate(async () => {
      await WaffleLazy.need("WaffleActiveBarMenu");
      await WaffleBars.sync();
      WaffleBars.setList("schematic", ["select", "undo", "redo", "fit", "zoom-in", "zoom-out", "grid", "delete", "rotate", "paste", "move-object"]);
      await WaffleBars.loadIcons(); WaffleBars.render();
      const face = a => { const b = document.querySelector('#tools [data-action="' + a + '"]'); return b?.querySelector("use")?.getAttribute("href") || b?.querySelector(".tool-text")?.textContent || null; };
      const out = {};
      for (const a of ["undo", "redo", "fit", "zoom-in", "zoom-out", "grid", "delete", "rotate", "paste", "move-object"]) out[a] = face(a);
      out.count = WaffleKeymap.commands().filter(c => c.builtin && c.icon).length;
      // A text face: the 28 px tool, wider, one line, ellipsis past four tool widths; the full name stays in the tooltip.
      const paste = document.querySelector('#tools [data-action="paste"]'), icon = document.querySelector('#tools [data-action="undo"]');
      const box = paste.getBoundingClientRect(), text = paste.querySelector(".tool-text"), style = getComputedStyle(paste);
      out.text = {height:box.height === icon.getBoundingClientRect().height, wider:box.width > icon.getBoundingClientRect().width,
        radius:style.borderRadius === getComputedStyle(icon).borderRadius, oneLine:text.getBoundingClientRect().height < box.height,
        tooltip:paste.dataset.tooltip || paste.title};
      const iconWidth = icon.getBoundingClientRect().width;
      WaffleBars.setList("schematic", ["select", "sch-sync-entries"]);
      const long = document.querySelector('#tools [data-action="sch-sync-entries"]');
      out.capped = long.getBoundingClientRect().width <= 4 * iconWidth + 1 &&long.querySelector(".tool-text").scrollWidth > long.querySelector(".tool-text").clientWidth;
      WaffleBars.reset();
      return out;
    });
    const {count, text, capped, ...faces} = r;
    assert.deepEqual(text, {height:true, wider:true, radius:true, oneLine:true, tooltip:"Paste"}, "the text face keeps the tool's height, radius and tooltip");
    assert.equal(capped, true, "a long title is cut with an ellipsis at four tool widths");
    assert.deepEqual(faces, {undo:"#i-undo", redo:"#i-redo", fit:"#i-fit", "zoom-in":"#i-plus", "zoom-out":"#i-minus", grid:"#i-grid", delete:"#i-delete", rotate:"#i-rotate",
      paste:"Paste", "move-object":"Move object"}, "faces reuse the symbols the chrome and the palette draw; Paste does not borrow Zoom in's plus");
    console.log("PASS command icons: " + count + " built-in commands draw an existing symbol");
  } finally { await page.close(); }
}

async function extensionsAndMacros(browser) {
  const page = await open(browser, {prefs:{"butter.macros":true}});
  try {
    // A customised bar first: an extension installed later still reaches it, once, at the end.
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleActiveBarMenu");
      WaffleBars.setList("schematic", ["select", "pan", "|", "route", "fit"]);
    });
    // An extension's Active Bar button (api.ui.addActiveBarButton, unchanged) is an ordinary item.
    await page.evaluate(() => {
      const manifest = {id:"test.barbutton", name:"Bar Button", version:"1.0.0", apiVersion:1, main:"main.js", activationEvents:["onStartup"], permissions:["ui:command"],
        contributes:{commands:[{command:"bar.hello", title:"Say Hello"}]}};
      const files = {"waffle-extension.json":JSON.stringify(manifest),
        "main.js":'exports.activate = api => {api.commands.register("bar.hello", () => api.ui.showMessage("Bar hello ran")); api.ui.addActiveBarButton({command:"bar.hello", title:"Say Hello"});};'};
      globalThis.__install = WaffleLazy.need("WaffleExtensions").then(() => WaffleExtensions.install(files));
    });
    await page.waitForFunction(() => document.querySelector("dialog.ext-consent[open]"), null, {timeout:20000});
    await page.evaluate(() => [...document.querySelectorAll("dialog.ext-consent[open] button")].find(b => b.textContent === "Install").click());
    await page.waitForFunction(() => document.querySelector('#tools .ext-tool[data-command="bar.hello"]'), null, {timeout:20000});
    await settle(page);
    assert.equal((await visible(page)).at(-1), "bar.hello", "a new extension button joins the customised bar at its end");
    assert.deepEqual(await page.evaluate(() => [WafflePrefs.get("workbench.bars").active.schematic, WafflePrefs.get("workbench.bars").seen]),
      [["select", "pan", "|", "route", "fit", "bar.hello"], {schematic:["bar.hello"]}]);
    // Removed, it stays removed, also after a reload.
    await page.evaluate(() => WaffleBars.setList("schematic", ["select", "pan", "|", "route", "fit"]));
    await page.reload();
    await demo(page);
    // The extension starts again (onStartup) and adds its button; the bar must leave it out.
    await page.evaluate(() => WaffleLazy.need("WaffleExtensions"));
    await page.waitForFunction(() => document.querySelector('.ext-tool[data-command="bar.hello"]') || WaffleExtensions.list().some(r => r.id === "test.barbutton" && r.status === "active"), null, {timeout:60000})
      .catch(async e => { throw Error(e.message + " " + JSON.stringify(await page.evaluate(() => WaffleExtensions.list().map(r => [r.id, r.status])))); });
    await settle(page); await wait(500);
    assert.equal((await visible(page)).includes("bar.hello"), false, "a removed extension button stays removed");
    assert.deepEqual(await page.evaluate(() => WafflePrefs.get("workbench.bars").active.schematic), ["select", "pan", "|", "route", "fit"]);
    await page.evaluate(() => WaffleBars.reset());
    await settle(page);
    assert.equal((await visible(page)).at(-1), "bar.hello", "the default bar takes extension buttons at its end");
    const ext = await page.evaluate(async () => {
      const k = "schematic";
      WaffleBars.setList(k, ["bar.hello", "select", "route"]); await new Promise(r => setTimeout(r, 100));
      const moved = [...document.getElementById("tools").children].map(n => n.dataset.command || n.dataset.action);
      // The button goes the way of a key: refused in a presentation, as any command.
      let showing = true; WaffleNavHost.addLiveTool({name:"presentation", mode:true, viewOnly:true, live:() => showing, cancel() { showing = false; }});
      document.querySelector('#tools .ext-tool[data-command="bar.hello"]').click();
      const said = document.getElementById("status").textContent; showing = false;
      document.querySelector('#tools .ext-tool[data-command="bar.hello"]').click();
      let ran = 0;
      for (let i = 0; i < 40 && !ran; i++) { await new Promise(r => setTimeout(r, 100)); ran = document.body.innerText.includes("Bar hello ran") ? 1 : 0; }
      WaffleBars.setList(k, ["select", "route"]); await new Promise(r => setTimeout(r, 100));
      const parked = !document.querySelector('#tools .ext-tool[data-command="bar.hello"]');
      WaffleBars.reset(); await new Promise(r => setTimeout(r, 100));
      return {said, moved, ran, parked, back:!!document.querySelector('#tools .ext-tool[data-command="bar.hello"]')};
    });
    assert.deepEqual(ext, {said:"End the presentation first.", moved:["bar.hello", "select", "route"], ran:1, parked:true, back:true}, "an extension button is an ordinary item");
    // Macros: one without parameters runs at once; one with parameters opens Run….
    await page.waitForFunction(() => globalThis.WaffleButterEditor && globalThis.WaffleMacros, null, {timeout:20000});
    const macros = await page.evaluate(async () => {
      const save = macro => WaffleButterEditor.apply("butter.macros.save", {macro:{format:"waffle-macro", version:1, ...macro}});
      await save({name:"Thin tracks", alias:"thin", steps:[{command:"butter.macros.set-track-width", args:{width:0.2}}]});
      await save({name:"Set width", alias:"width", parameters:[{name:"w", type:"number"}], steps:[{command:"butter.macros.set-track-width", args:{width:{$parameter:"w"}}}]});
      for (let i = 0; i < 50 && !WaffleKeymap.command("butter.macros.alias.width"); i++) await new Promise(r => setTimeout(r, 100));
      // Without parameters the command itself asks for them through a status message only.
      await WaffleKeymap.command("butter.macros.alias.width").run();
      const bare = document.getElementById("status").textContent;
      WaffleBars.setList("schematic", [...WaffleBars.defaultList("schematic"), "butter.macros.alias.thin", "butter.macros.alias.width"]);
      await new Promise(r => setTimeout(r, 100));
      const thin = document.querySelector('#tools [data-bar-run="butter.macros.alias.thin"]'), width = document.querySelector('#tools [data-bar-run="butter.macros.alias.width"]');
      const face = thin.querySelector(".tool-text")?.textContent;
      thin.click(); await new Promise(r => setTimeout(r, 1200));
      const ranThin = document.getElementById("status").textContent, dialogsAfterThin = document.querySelectorAll("dialog[open]").length;
      width.click();
      for (let i = 0; i < 40 && ![...document.querySelectorAll("dialog[open]")].some(d => /Run Set width/.test(d.textContent)); i++) await new Promise(r => setTimeout(r, 100));
      const run = [...document.querySelectorAll("dialog[open]")].find(d => /Run Set width/.test(d.textContent));
      [...(run?.querySelectorAll("button") || [])].find(b => b.textContent === "Cancel")?.click();
      return {bare, face, label:thin.getAttribute("aria-label"), ranThin, dialogsAfterThin, run:!!run};
    });
    assert.equal(macros.bare, "Provide macro parameter w.", "a parameterised macro's command, run bare, only reports the missing parameter");
    assert.equal(macros.label, "Thin tracks"); assert.equal(macros.face, "Thin tracks", "a macro's text face is its name");
    assert.match(macros.ranThin, /PCB|track|changes/i, "a macro without parameters runs at once");
    assert.equal(macros.run, true, "a macro with parameters opens Run…");
    // Macros switched off: the button is not drawn, the stored id stays.
    await page.evaluate(() => WafflePrefs.set("butter.macros", false));
    await page.waitForFunction(() => !WaffleKeymap.command("butter.macros.alias.thin"), null, {timeout:10000});
    await settle(page);
    assert.equal(await page.evaluate(() => !!document.querySelector('#tools [data-bar-run="butter.macros.alias.thin"]')), false);
    assert.equal(await page.evaluate(() => WafflePrefs.get("workbench.bars").active.schematic.includes("butter.macros.alias.thin")), true, "unknown ids are kept");
    // Switched on again, the macros register and their buttons return without another edit.
    await page.evaluate(() => WafflePrefs.set("butter.macros", true));
    await page.waitForFunction(() => document.querySelector('#tools [data-bar-run="butter.macros.alias.thin"]'), null, {timeout:15000});
    console.log("PASS extension buttons and macros are ordinary bar items; Run… opens for parameters");
  } finally { await page.close(); }
}

async function widgetsAndPower(browser) {
  const page = await open(browser);
  try {
    assert.equal((await visible(page)).includes("insert-palette"), true, "Widgets shows on the schematic bar");
    const w = await page.evaluate(async () => {
      const E = await WaffleLazy.need("WaffleExtensionWidgetDeclarations");
      E.install({id:"test.counter", manifest:{id:"test.counter", permissions:["ui:widgets"], contributes:{commands:[{command:"c.render", title:"Render"}],
        widgets:[{id:"counter", name:"Counter Widget", render:"c.render", inputs:[], state:{count:{type:"number", min:0, max:100, default:0}},
          fallback:{type:"text", text:"Counter"}, size:{min:[10, 10], preferred:[20, 20], max:[80, 40]}}]}}}, {current:() => true, async invoke() { return {state:{}}; }});
      const button = () => document.querySelector('#tools [data-tool-group="widgets"]');
      WaffleActiveBar.open(button());
      for (let i = 0; i < 60 && !document.querySelector("#active-bar-flyout [role=menuitem]"); i++) await new Promise(r => setTimeout(r, 100));
      const items = [...document.querySelectorAll("#active-bar-flyout [role=menuitem]")].map(b => b.getAttribute("aria-label"));
      const n = WaffleNavHost.doc().items.length;
      [...document.querySelectorAll("#active-bar-flyout [role=menuitem]")].find(b => b.getAttribute("aria-label") === "Rich text").click();
      for (let i = 0; i < 40 && WaffleNavHost.doc().items.length === n; i++) await new Promise(r => setTimeout(r, 100));
      const added = WaffleNavHost.doc().items.length - n, face = button().dataset.barRun;
      WaffleNavHost.executeKey("escape");
      return {items, added, face};
    });
    for (const name of ["Rich text", "Calculation", "Table", "To-do list", "Counter Widget"]) assert.ok(w.items.includes(name), name + " is in Widgets: " + w.items.join(", "));
    const {items, ...state} = w;
    assert.deepEqual(state, {added:1, face:"insert:rich-text"});
    // VDD and GND arm Place › Power Port with their nets and place them (VDD first, before WaffleSchPlace loads).
    const power = await page.evaluate(async () => {
      const icons = {
        vddUse: document.querySelector('#tools [data-power-net="VDD"] use')?.getAttribute("href"),
        gndUse: document.querySelector('#tools [data-power-net="GND"] use')?.getAttribute("href"),
        vddInfo: WaffleBars.info("power:VDD", "schematic").icon,
        barInfo: WaffleBars.info("power:+5V", "schematic").icon,
        gndInfo: WaffleBars.info("power:GND", "schematic").icon
      };
      const out = [];
      for (const net of ["VDD", "GND"]) {
        document.querySelector('#tools [data-power-net="' + net + '"]').click();
        for (let i = 0; i < 40 && WaffleNavHost.tool() !== "sch-place"; i++) await new Promise(r => setTimeout(r, 100));
        const n = WaffleNavHost.doc().items.length;
        WaffleNavHost.executeKey("place-at-pointer", [20 + out.length * 10, 20]);
        await new Promise(r => setTimeout(r, 200));
        const item = WaffleNavHost.doc().items.slice(n).find(i => i.kind === "power");
        out.push([item?.text, item?.style, item?.showName]);
        WaffleNavHost.executeKey("escape"); WaffleNavHost.executeKey("escape");
      }
      return {icons, out};
    });
    assert.deepEqual(power.icons, {vddUse: "#i-power-vdd", gndUse: "#i-power-gnd", vddInfo: "power-vdd", barInfo: "power-bar", gndInfo: "power-gnd"});
    assert.deepEqual(power.out, [["VDD", "bar", true], ["GND", "gnd", true]]);
    console.log("PASS Widgets is the notebook's insert catalogue (extension widgets too); GND and VDD place their nets");
  } finally { await page.close(); }
}

async function settings(browser) {
  const page = await open(browser);
  try {
    const r = await page.evaluate(async () => {
      await WaffleLazy.need("WaffleActiveBarMenu");
      WaffleBars.setList("pcb", ["select", "|", {face:"route", more:["route-diffpair", "via"]}, "unknown.cmd"]);
      WafflePref.set("workbench.barFaces", {schematic:{select:"pan"}});
      const text = WafflePrefs.exportSettings(), data = JSON.parse(text);
      WafflePrefs.reset(["workbench.bars"]); WaffleBars.clearFaces();
      const cleared = [WafflePrefs.get("workbench.bars") ?? null, (WafflePref.get("workbench.barFaces") ?? null)];
      const result = WafflePrefs.importSettings(text);
      await new Promise(r => setTimeout(r, 100));
      return {exported:[data.prefs["workbench.bars"], data.prefs["workbench.barFaces"]], cleared, applied:result.applied,
        back:[WafflePrefs.get("workbench.bars"), (WafflePref.get("workbench.barFaces") ?? null)], face:document.querySelector("#tools > :first-child").dataset.action};
    });
    assert.deepEqual(r.exported, [{version:1, active:{pcb:["select", "|", {face:"route", more:["route-diffpair", "via"]}, "unknown.cmd"]}}, {schematic:{select:"pan"}}]);
    assert.deepEqual(r.cleared, [null, null]);
    assert.deepEqual(r.back, r.exported, "export and import carry the bars and the faces");
    assert.equal(r.face, "pan", "an imported face applies at once");
    console.log("PASS settings export and import carry the bars and the remembered faces");
  } finally { await page.close(); }
}

// An extension's Active Bar button as the extension host builds it (extensions.js ui.menu "activeBar"),
// without an install: a text face, data-command, data-extension and an optional `when`.
const extensionButton = (page, id, when = "") => page.evaluate(({id, when}) => {
  const b = document.createElement("button"), s = document.createElement("span");
  b.type = "button"; b.className = "tool ext-tool"; b.dataset.command = id; b.dataset.extension = "test.fixture";
  if (when) b.dataset.when = when;
  b.title = id; b.setAttribute("aria-label", id); s.className = "tool-text"; s.textContent = id; b.append(s);
  globalThis.__ran ||= {}; b.addEventListener("click", () => { globalThis.__ran[id] = (globalThis.__ran[id] || 0) + 1; });
  document.getElementById("tools").append(b);
}, {id, when});
const flyoutRows = page => page.evaluate(() => [...document.querySelectorAll("#active-bar-flyout > *")].map(n => n.tagName === "HR" ? "|" : n.getAttribute("aria-label")));
const waitFlyout = page => page.waitForFunction(() => document.querySelector("#active-bar-flyout [role=menuitem]"), null, {timeout:8000});

// [P2] An overflowed group stays a group: its commands are a section of More tools, and choosing one
// there makes it the group's face. 770 × 600: the macOS host's narrowest window.
const crowded = ["select", "pan", "|", "library", "junction", "label", "power:GND", "power:VDD", "|", "measure", "comment-mode",
  "fit", "zoom-in", "zoom-out", "undo", "redo", "grid", "|", "route", "sch-port"];
async function overflowGroups(browser) {
  const page = await open(browser, {viewport:{width:770, height:600}});
  try {
    await page.evaluate(async list => { await WaffleLazy.need("WaffleActiveBarMenu"); WaffleBars.setList("schematic", list); }, crowded);
    await settle(page);
    assert.equal(await page.evaluate(() => document.querySelector('#tools [data-action="route"]').hasAttribute("data-overflow")), true, "the Wire group overflows");
    await page.evaluate(() => document.querySelector("#tools [data-tool-group=overflow]").click());
    await waitFlyout(page);
    const rows = await flyoutRows(page), at = rows.indexOf("Wire");
    assert.deepEqual(rows.slice(at - 1, at + 3), ["|", "Wire", "Split wire", "|"], "the group's commands are one section: " + rows.join(", "));
    await page.evaluate(() => [...document.querySelectorAll("#active-bar-flyout [role=menuitem]")].find(b => b.getAttribute("aria-label") === "Split wire").click());
    await settle(page);
    assert.deepEqual(await page.evaluate(() => [WaffleNavHost.tool(), (WafflePref.get("workbench.barFaces") ?? null)]), ["split-wire", {schematic:{route:"split-wire"}}],
      "choosing from the section runs the command and makes it the group's face");
    console.log("PASS overflow keeps groups: an overflowed group is a section of More tools");
  } finally { await page.close(); }
}
// [P2] More tools is a flyout owner like the others: Down Arrow, a long press and a right-click open it.
async function overflowKeyboard(browser) {
  const page = await open(browser, {viewport:{width:770, height:600}});
  try {
    await page.evaluate(async list => { await WaffleLazy.need("WaffleActiveBarMenu"); WaffleBars.setList("schematic", list); }, crowded);
    await settle(page);
    await page.evaluate(() => document.querySelector("#tools [data-tool-group=overflow]").focus());
    await page.keyboard.press("ArrowDown");
    await waitFlyout(page).catch(() => assert.fail("Down Arrow on More tools opens it"));
    assert.equal(await page.evaluate(() => document.activeElement.closest("#active-bar-flyout") != null), true, "focus moves into the menu");
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(() => document.activeElement.dataset.toolGroup), "overflow", "Escape returns to More tools");
    // Roving focus reaches it from the last visible tool with the arrow keys.
    await page.evaluate(() => [...document.querySelectorAll("#tools > .tool")].filter(n => n.getClientRects().length && n.dataset.toolGroup !== "overflow").at(-1).focus());
    await page.keyboard.press("ArrowRight");
    assert.equal(await page.evaluate(() => document.activeElement.dataset.toolGroup), "overflow");
    const box = await page.evaluate(() => { const r = document.querySelector("#tools [data-tool-group=overflow]").getBoundingClientRect(); return {x:r.x + r.width / 2, y:r.y + r.height / 2}; });
    await page.mouse.move(box.x, box.y); await page.mouse.down(); await wait(600); await page.mouse.up();
    await waitFlyout(page).catch(() => assert.fail("a long press opens More tools"));
    await page.keyboard.press("Escape");
    console.log("PASS More tools opens on Down Arrow and a long press, and is a roving member of the bar");
  } finally { await page.close(); }
}

// [P2] An icon load that finishes after a kind switch draws the kind on screen, not the one it began on.
async function iconsAfterKindSwitch(browser) {
  const page = await open(browser);
  try {
    await page.evaluate(async () => {
      const real = WaffleLazy;
      let release; const gate = new Promise(r => { release = r; });
      globalThis.__release = () => { release(); globalThis.WaffleLazy = real; };
      globalThis.WaffleLazy = {...real, need:(name, ...rest) => name === "WafflePalette" ? gate.then(() => real.need(name, ...rest)) : real.need(name, ...rest)};
      await real.need("WaffleActiveBarMenu");
      WaffleBars.setList("schematic", ["select", "paste", "pan"]); // Paste has no icon: its face waits for the palette's table
    });
    await kind(page, "pcb");
    await page.evaluate(() => globalThis.__release());
    await settle(page); await wait(300);
    assert.deepEqual(await visible(page), ["select", "pan", "|", "library", "route", "via", "polygon-pour", "label", "|", "measure", "comment-mode"], "the board keeps its own bar");
    await kind(page, "schematic");
    assert.deepEqual(await visible(page), ["select", "paste", "pan"]);
    console.log("PASS icon loads draw the current kind");
  } finally { await page.close(); }
}

// [P2] An extension button can be a group's face: it keeps its own click, and its flyout opens.
async function extensionFace(browser) {
  const page = await open(browser);
  try {
    await page.evaluate(() => WaffleLazy.need("WaffleActiveBarMenu"));
    await extensionButton(page, "test.hello");
    await page.evaluate(() => WaffleBars.setList("schematic", ["select", "pan", "|", {face:"test.hello", more:["fit"]}]));
    await settle(page);
    const ext = 'document.querySelector(\'#tools .ext-tool[data-command="test.hello"]\')';
    assert.deepEqual(await page.evaluate(`[${ext}?.getClientRects().length > 0, ${ext}?.getAttribute("aria-haspopup"), !!${ext}?.dataset.toolGroup]`), [true, "menu", true],
      "the extension button is drawn as the group's face");
    await page.evaluate(`${ext}.click()`);
    assert.equal(await page.evaluate(() => globalThis.__ran["test.hello"]), 1, "a click runs the extension's command");
    await page.evaluate(`${ext}.focus()`);
    await page.keyboard.press("ArrowDown");
    await waitFlyout(page);
    const rows = await flyoutRows(page);
    assert.equal(rows.length, 2, "its flyout: " + rows.join(", "));
    assert.equal(rows[0], "test.hello");
    // Another command becomes the face; choosing the extension again brings its own button back and runs it.
    await page.keyboard.press("ArrowDown"); await page.keyboard.press("Enter"); await settle(page);
    assert.deepEqual(await page.evaluate(() => (WafflePref.get("workbench.barFaces") ?? null)), {schematic:{"test.hello":"fit"}});
    await page.evaluate(() => WaffleActiveBar.open(document.querySelector('#tools [data-action="fit"]')));
    await waitFlyout(page);
    await page.evaluate(() => [...document.querySelectorAll("#active-bar-flyout [role=menuitem]")].find(b => b.getAttribute("aria-label") === "test.hello").click());
    await settle(page);
    assert.deepEqual(await page.evaluate(() => [(WafflePref.get("workbench.barFaces") ?? null), globalThis.__ran["test.hello"]]), [null, 2]);
    assert.equal(await page.evaluate(`${ext}?.getClientRects().length > 0`), true);
    // Out of the group it is a plain button again.
    await page.evaluate(() => WaffleBars.setList("schematic", ["select", "test.hello"]));
    assert.deepEqual(await page.evaluate(`[${ext}.hasAttribute("aria-haspopup"), ${ext}.hasAttribute("data-tool-group"), ${ext}.classList.contains("has-flyout")]`), [false, false, false]);
    console.log("PASS an extension button can be a group's face");
  } finally { await page.close(); }
}

// [P2] A remembered face is shown only while its group holds it.
async function facesFollowGroups(browser) {
  const page = await open(browser);
  try {
    const replaced = await page.evaluate(async () => {
      await WaffleLazy.need("WaffleActiveBarMenu");
      const second = () => document.querySelector("#tools > :nth-child(2)").dataset.action;
      WaffleBars.setList("schematic", ["select", {face:"measure", more:["goto-location", "goto-object"]}]);
      WafflePref.set("workbench.barFaces", {schematic:{measure:"goto-object"}}); WaffleBars.render();
      const before = second();
      WaffleBars.setList("schematic", ["select", {face:"measure", more:["comment-mode"]}]);
      const after = second();
      // A built-in group too: Select's flyout never holds Fit.
      WaffleBars.setList("schematic", null);
      WafflePref.set("workbench.barFaces", {schematic:{select:"fit"}}); WaffleBars.render();
      return [before, after, document.querySelector("#tools > :first-child").dataset.action];
    });
    assert.deepEqual(replaced, ["goto-object", "measure", "select"], "a face its group does not hold falls back to the group's own face");
    console.log("PASS remembered faces follow their groups");
  } finally { await page.close(); }
}
// [P2] Settings import and Reset All redraw the bar when only the faces change.
async function facesFollowSettings(browser) {
  const page = await open(browser);
  try {
    // The reviewer's case: the default bar, nothing stored but one face chosen from a flyout.
    const reset = await page.evaluate(async () => {
      const P = await WaffleLazy.need("WafflePrefs"); P.reset();
      await WaffleLazy.need("WaffleActiveBarMenu");
      WaffleActiveBar.open(document.querySelector('#tools [data-action="select"]'));
      for (let i = 0; i < 40 && !document.querySelector("#active-bar-flyout [role=menuitem]"); i++) await new Promise(r => setTimeout(r, 50));
      [...document.querySelectorAll("#active-bar-flyout [role=menuitem]")].find(b => b.getAttribute("aria-label") === "Pan").click();
      await new Promise(r => setTimeout(r, 100));
      const prefs = Object.keys(P.changed()), before = document.querySelector("#tools > :first-child").dataset.action;
      (await WaffleLazy.need("WafflePrefsStorage")).resetAll();
      await new Promise(r => setTimeout(r, 100));
      return [prefs, before, (WafflePref.get("workbench.barFaces") ?? null), document.querySelector("#tools > :first-child").dataset.action];
    });
    assert.deepEqual(reset, [["workbench.barFaces"], "pan", null, "select"], "Reset All settings redraws the bar without its faces, with nothing else stored");
    // An import that changes only the faces (no preference, no key map in the file).
    const imported = await page.evaluate(async () => {
      const P = await WaffleLazy.need("WafflePrefs"), data = JSON.parse(P.exportSettings());
      data.prefs["workbench.barFaces"] = {schematic:{select:"pan"}}; delete data.keymap; delete data.theme;
      P.importSettings(JSON.stringify(data));
      await new Promise(r => setTimeout(r, 100));
      return document.querySelector("#tools > :first-child").dataset.action;
    });
    assert.equal(imported, "pan", "an imported face applies at once");
  } finally { await page.close(); }
  // The same import before the bar code has loaded (an uncustomised bar loads none).
  const fresh = await open(browser);
  try {
    const imported = await fresh.evaluate(async () => {
      const loaded = !!globalThis.WaffleBars, P = await WaffleLazy.need("WafflePrefs"), data = JSON.parse(P.exportSettings());
      data.prefs["workbench.barFaces"] = {schematic:{select:"pan"}}; delete data.keymap; delete data.theme;
      P.importSettings(JSON.stringify(data));
      for (let i = 0; i < 40 && document.querySelector("#tools > :first-child").dataset.action !== "pan"; i++) await new Promise(r => setTimeout(r, 50));
      return [loaded, document.querySelector("#tools > :first-child").dataset.action];
    });
    assert.deepEqual(imported, [false, "pan"], "an imported face applies at once on a bar that loaded no bar code yet");
    console.log("PASS remembered faces follow settings import and Reset All");
  } finally { await fresh.close(); }
}

// [P2] An extension button whose context depends on the selection still belongs to the kind's bar.
async function conditionalExtensions(browser) {
  const page = await open(browser);
  try {
    await page.evaluate(async () => { await WaffleLazy.need("WaffleActiveBarMenu"); await WaffleLazy.need("WafflePrefs"); });
    await extensionButton(page, "test.idle", "!selection");
    await extensionButton(page, "test.board", "pcb");
    await settle(page);
    const defaults = await page.evaluate(() => WaffleBars.defaultList("schematic"));
    assert.equal(defaults.includes("test.idle"), true, "a !selection button is on the schematic's default bar: " + defaults.slice(-3));
    assert.equal(defaults.includes("test.board"), false);
    await page.evaluate(() => { document.querySelector('#tools [data-command="test.idle"]').remove(); WaffleBars.setList("schematic", ["select", "pan"]); });
    await extensionButton(page, "test.idle", "!selection");
    await settle(page);
    assert.deepEqual(await page.evaluate(() => WafflePrefs.get("workbench.bars").active.schematic), ["select", "pan", "test.idle"], "it joins a customised bar once");
    console.log("PASS conditional extension buttons belong to their kinds");
  } finally { await page.close(); }
}
// An installed extension's button with a `when` clause shows while the clause holds: it follows the
// selection by the next frame.
async function whenFollowsSelection(browser) {
  const page = await open(browser);
  try {
    await page.evaluate(() => {
      const manifest = {id:"test.whenbutton", name:"When Button", version:"1.0.0", apiVersion:1, main:"main.js", activationEvents:["onStartup"], permissions:["ui:command"],
        contributes:{commands:[{command:"when.sel", title:"On Selection"}], menus:{activeBar:[{command:"when.sel", when:"selection"}]}}};
      const files = {"waffle-extension.json":JSON.stringify(manifest), "main.js":'exports.activate = api => {api.commands.register("when.sel", () => {});};'};
      globalThis.__install = WaffleLazy.need("WaffleExtensions").then(() => WaffleExtensions.install(files));
    });
    await page.waitForFunction(() => document.querySelector("dialog.ext-consent[open]"), null, {timeout:20000});
    await page.evaluate(() => [...document.querySelectorAll("dialog.ext-consent[open] button")].find(b => b.textContent === "Install").click());
    await page.waitForFunction(() => document.querySelector('#tools .ext-tool[data-command="when.sel"]'), null, {timeout:20000});
    await settle(page);
    const shown = () => page.evaluate(async () => {
      for (let n = 0; n < 2; n++) await new Promise(r => requestAnimationFrame(r));
      return !document.querySelector('#tools .ext-tool[data-command="when.sel"]').hidden;
    });
    await page.evaluate(() => WaffleNavHost.select([]));
    assert.equal(await shown(), false, "hidden with nothing selected");
    await page.evaluate(() => WaffleNavHost.select([WaffleNavHost.doc().items.find(i => i.kind === "part").id]));
    assert.equal(await shown(), true, "shown once something is selected");
    await page.evaluate(() => WaffleNavHost.select([]));
    assert.equal(await shown(), false, "hidden again when the selection is cleared");
    console.log("PASS an extension button's when clause follows the selection");
  } finally { await page.close(); }
}
// [P2] A newcomer a full bar cannot take is written once, not on every pass.
async function fullBarWrites(browser) {
  const page = await open(browser);
  try {
    await page.evaluate(async () => { await WaffleLazy.need("WaffleActiveBarMenu"); await WaffleLazy.need("WafflePrefs"); });
    await extensionButton(page, "test.late");
    const writes = await page.evaluate(async () => {
      const P = WafflePrefs, wait = () => new Promise(r => setTimeout(r, 30));
      let n = 0;
      globalThis.WafflePrefs = {...P, set(k, v) { if (k === "workbench.bars" && ++n > 20) throw Error("runaway writes"); return P.set(k, v); }};
      try {
        // 24 items, and 64 other buttons met before: the seen list is full too.
        P.set("workbench.bars", {version:1, active:{schematic:["select", ...Array(23).fill("|")]}, seen:{schematic:Array.from({length:64}, (_, i) => "gone.ext" + i)}});
        await wait();
        const first = n;
        for (let i = 0; i < 6; i++) { WaffleBars.render(); await wait(); }
        return {first, later:n - first, met:P.get("workbench.bars").seen.schematic.includes("test.late")};
      } finally { globalThis.WafflePrefs = P; }
    });
    assert.deepEqual(writes, {first:1, later:0, met:true}, "renders that change nothing write nothing");
    console.log("PASS a full bar is written once for a newcomer it cannot take, then not again");
  } finally { await page.close(); }
}

// [P2] At 770 × 380 with Comfortable density the Widgets menu stays inside the window and scrolls.
async function widgetsMenuFits(browser) {
  const page = await open(browser, {viewport:{width:770, height:380}});
  try {
    await page.evaluate(() => WaffleTheme.set({density:"comfortable"}));
    await settle(page);
    await page.evaluate(() => WaffleActiveBar.open(document.querySelector('#tools [data-tool-group="widgets"]')));
    await waitFlyout(page); await wait(300);
    const menu = await page.evaluate(async () => {
      const f = document.getElementById("active-bar-flyout"), box = f.getBoundingClientRect(), items = [...f.querySelectorAll("[role=menuitem]")];
      const inside = n => { const r = n.getBoundingClientRect(), b = f.getBoundingClientRect(); return r.top >= b.top - 1 && r.bottom <= b.bottom + 1; };
      const first = inside(items[0]);
      items.at(-1).focus(); await new Promise(r => setTimeout(r, 50));
      return {top:Math.round(box.top), bottom:Math.round(box.bottom), height:innerHeight, first, last:inside(items.at(-1)), scroll:f.classList.contains("menu-scroll")};
    });
    assert.ok(menu.top >= 0 && menu.bottom <= menu.height, `the Widgets menu stays in the window: ${menu.top}…${menu.bottom} of ${menu.height}`);
    assert.deepEqual([menu.first, menu.last, menu.scroll], [true, true, true], "its first command shows, the last scrolls into view, the menu scrolls as long menus do");
    console.log("PASS the Widgets menu scrolls inside a 770 × 500 window");
  } finally { await page.close(); }
}
// [P2] Preferences › Toolbars fits a 390 × 790 touch screen without sideways scrolling.
async function toolbarsFitsTouch(browser) {
  const page = await open(browser, {viewport:{width:390, height:790}, hasTouch:true, isMobile:true});
  try {
    await page.evaluate(() => WaffleNavHost.act("customise-active-bar"));
    await page.waitForFunction(() => document.querySelector(".prf-page [role=tree] .ui-row"), null, {timeout:15000});
    await settle(page);
    const fit = await page.evaluate(() => {
      const p = document.querySelector(".prf-page"), parts = p.querySelectorAll(".ui-settings-group-head > *, .ui-settings-row > *");
      const out = [...parts].filter(n => n.getBoundingClientRect().right > p.getBoundingClientRect().right + 1);
      return {client:p.clientWidth, scroll:p.scrollWidth, out:out.map(n => n.textContent || n.className)};
    });
    assert.ok(fit.client >= fit.scroll - 1, `Preferences › Toolbars fits 390 px: ${fit.scroll} px of content in ${fit.client} px (${fit.out.join(", ")})`);
    console.log("PASS Preferences › Toolbars fits a 390 px touch screen");
  } finally { await page.close(); }
}

// [P3] Toolbars: Alt+↑/↓ keeps focus and expansion on the item that moved.
async function toolbarsKeepFocus(browser) {
  const page = await open(browser);
  try {
    await page.evaluate(() => WaffleNavHost.act("customise-active-bar"));
    await page.waitForFunction(() => document.querySelector(".prf-page [role=tree] .ui-row"), null, {timeout:15000});
    const row = title => `[...document.querySelectorAll(".prf-page [role=tree] > .ui-row")].find(x => x.querySelector(".ui-row-title").textContent === ${JSON.stringify(title)})`;
    const press = async (title, key, mods = {}) => {
      await page.evaluate(({row, key, mods}) => { const r = eval(row); r.focus(); r.dispatchEvent(new KeyboardEvent("keydown", {key, bubbles:true, ...mods})); }, {row:row(title), key, mods});
      await settle(page);
    };
    const state = () => page.evaluate(() => ({focus:document.activeElement.querySelector?.(".ui-row-title")?.textContent,
      expanded:[...document.querySelectorAll('.prf-page [role=tree] > .ui-row[aria-expanded="true"]')].map(r => r.querySelector(".ui-row-title").textContent)}));
    const order = () => page.evaluate(() => WafflePrefs.get("workbench.bars").active.schematic.slice(3, 6).map(x => x.face || x));
    await press("Wire", "ArrowRight");
    await press("Wire", "ArrowDown", {altKey:true});
    assert.deepEqual(await order(), ["library", "junction", "route"]);
    assert.deepEqual(await state(), {focus:"Wire", expanded:["Wire"]}, "Alt+↓ keeps the expanded group expanded and focused");
    await press("Place component", "ArrowRight");
    await press("Wire", "ArrowUp", {altKey:true});
    await press("Wire", "ArrowUp", {altKey:true});
    assert.deepEqual(await order(), ["route", "library", "junction"]);
    assert.deepEqual(await state(), {focus:"Wire", expanded:["Wire", "Place component"]}, "moving past an expanded group keeps both expanded and focus on the moved one");
    console.log("PASS Toolbars keeps focus and expansion with the item that moves");
  } finally { await page.close(); }
}
// [P3] A rebuilt bar shows the editor's state at once: Undo disabled with nothing to undo, a face
// chosen from a flyout pressed while its tool is active.
async function barKeepsToolState(browser) {
  const page = await open(browser);
  try {
    const tools = await page.evaluate(async () => {
      await WaffleLazy.need("WaffleActiveBarMenu");
      WaffleBars.setList("schematic", ["select", "undo", "route"]);
      const undo = document.querySelector('#tools [data-action="undo"]').disabled, chrome = document.querySelector('[data-action="undo"]:not(#tools *)')?.disabled;
      WaffleActiveBar.open(document.querySelector('#tools [data-action="route"]'));
      for (let i = 0; i < 40 && !document.querySelector("#active-bar-flyout [role=menuitem]"); i++) await new Promise(r => setTimeout(r, 50));
      [...document.querySelectorAll("#active-bar-flyout [role=menuitem]")].find(b => b.getAttribute("aria-label") === "Split wire").click();
      await new Promise(r => setTimeout(r, 100));
      return {undo, chrome, tool:WaffleNavHost.tool(), pressed:document.querySelector('#tools [data-action="split-wire"]').getAttribute("aria-pressed")};
    });
    assert.equal(tools.chrome, true, "nothing to undo in a fresh demo");
    assert.deepEqual(tools, {undo:true, chrome:true, tool:"split-wire", pressed:"true"}, "the rebuilt buttons carry the editor's state");
    console.log("PASS a rebuilt bar carries the editor's disabled and pressed states");
  } finally { await page.close(); }
}
// [P3] A flyout whose button leaves the bar closes.
async function orphanMenuCloses(browser) {
  const page = await open(browser);
  try {
    const orphan = await page.evaluate(async () => {
      await WaffleLazy.need("WaffleActiveBarMenu");
      WaffleActiveBar.open(document.querySelector('#tools [data-action="select"]'));
      for (let i = 0; i < 40 && !document.querySelector("#active-bar-flyout [role=menuitem]"); i++) await new Promise(r => setTimeout(r, 50));
      const was = WaffleActiveBarMenu.isOpen();
      WaffleBars.setList("schematic", ["pan", "route"]);
      await new Promise(r => setTimeout(r, 300));
      return [was, WaffleActiveBarMenu.isOpen(), !!document.getElementById("active-bar-flyout")];
    });
    assert.deepEqual(orphan, [true, false, false], "the flyout closes when its button leaves the bar");
    console.log("PASS a flyout closes when its button leaves the bar");
  } finally { await page.close(); }
}

// Screenshots for the owner: the default bar, a customised bar with a macro and an overflow, the
// Toolbars page; light, dark and touch.
async function shots(browser) {
  if (!SHOTS) return;
  fs.mkdirSync(SHOTS, {recursive:true});
  for (const profile of [{name:"light"}, {name:"dark", colorScheme:"dark"}, {name:"touch", hasTouch:true, viewport:{width:1280, height:800}}]) {
    const page = await open(browser, {colorScheme:profile.colorScheme || "light", hasTouch:!!profile.hasTouch, viewport:profile.viewport,
      prefs:{"butter.macros":true}});
    try {
      await page.evaluate(theme => { document.documentElement.dataset.theme = theme; }, profile.colorScheme || "light");
      await settle(page);
      await page.screenshot({path:path.join(SHOTS, profile.name + "-1-default-bar.png")});
      await page.waitForFunction(() => globalThis.WaffleButterEditor && globalThis.WaffleMacros, null, {timeout:20000});
      await page.evaluate(async () => {
        await WaffleButterEditor.apply("butter.macros.save", {macro:{format:"waffle-macro", version:1, name:"Thin tracks", alias:"thin", steps:[{command:"butter.macros.set-track-width", args:{width:0.2}}]}});
        for (let i = 0; i < 50 && !WaffleKeymap.command("butter.macros.alias.thin"); i++) await new Promise(r => setTimeout(r, 100));
        await WaffleLazy.need("WaffleActiveBarMenu");
        WaffleBars.setList("schematic", ["select", "pan", "|", {face:"library", more:["sch-port", "power:+5V", "sch-text"]}, "route", "power:GND", "power:VDD", "insert-palette", "|",
          "butter.macros.alias.thin", "fit", "|", "measure", "comment-mode", "zoom-in", "zoom-out", "undo", "redo", "grid", "split-wire", "sch-bus"]);
      });
      await page.setViewportSize({width:900, height:profile.viewport?.height || 900});
      await settle(page);
      await page.evaluate(() => document.querySelector("#tools [data-tool-group=overflow]")?.click());
      await settle(page); await wait(300);
      await page.screenshot({path:path.join(SHOTS, profile.name + "-2-customised-bar-macro-overflow.png")});
      await page.evaluate(() => WaffleActiveBar.close(false));
      await page.setViewportSize(profile.viewport || {width:1440, height:900});
      await page.evaluate(() => WaffleNavHost.act("customise-active-bar"));
      await page.waitForFunction(() => document.querySelector(".prf-page [role=tree] .ui-row"));
      await page.evaluate(() => { const r = [...document.querySelectorAll(".prf-page [role=tree] > .ui-row")].find(x => x.getAttribute("aria-expanded") === "false"); r?.click(); });
      await settle(page); await wait(300);
      await page.screenshot({path:path.join(SHOTS, profile.name + "-3-toolbars-page.png")});
    } finally { await page.close(); }
  }
  console.log("wrote screenshots to " + SHOTS);
}

async function run(browser) {
  const sections = {contract, toolbarsPage, sticky, overflow, icons, extensionsAndMacros, widgetsAndPower, settings,
    overflowGroups, overflowKeyboard, iconsAfterKindSwitch, extensionFace, facesFollowGroups, facesFollowSettings, conditionalExtensions, whenFollowsSelection, fullBarWrites,
    widgetsMenuFits, toolbarsFitsTouch, toolbarsKeepFocus, barKeepsToolState, orphanMenuCloses, shots};
  for (const [name, section] of Object.entries(sections)) if (!ONLY || ONLY.has(name)) await section(browser);
}
if (require.main === module)
  require("../support/standalone-chromium.cjs")(() => process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"}, run, error => {console.error(error); process.exitCode = 1;});
module.exports = run;
