"use strict";
// The pcb-tools dialogs on the one builder, through the real app: each one's main action does its work and its other
// buttons do theirs, Enter in a field leaves the board alone (as on main, where none had a default action), and
// Escape closes (the Layer stack manager and Via templates ask first when there are changes to lose, as their Cancel
// does). Run: node tests/pcb/browser-pcb-tool-dialogs.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

async function openDemo(browser) {
  const page = await browser.newPage({viewport: {width: 1280, height: 800}});
  page.setDefaultTimeout(10000);
  page.errors = [];
  page.on("pageerror", e => page.errors.push(e.message));
  await page.goto(pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href);
  await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
  await page.waitForFunction(() => globalThis.WaffleNavHost?.doc().kind === "pcb");
  return page;
}
const act = (page, action) => page.evaluate(async action => {
  const scripts = WaffleLazy.forAction(action, "pcb");
  if (scripts) await WaffleLazy.need(scripts);
  WaffleNavHost.act(action);
}, action);
const undo = page => page.evaluate(() => WaffleNavHost.undoSteps().history.length);
// The focused control's name: its aria-label, else its row's caption, else its text.
const focused = page => page.evaluate(() => { const a = document.activeElement; return a?.getAttribute("aria-label") || a?.labels?.[0]?.firstElementChild?.textContent.trim() || a?.textContent.trim() || a?.tagName; });
const status = dialog => dialog.locator(".ui-dialog-status").textContent();
// How many tab stops a control group has (main's native select, select-multiple and radio group: one each).
const tabStops = group => group.evaluate(g => [...g.querySelectorAll("*")].filter(n => n.tabIndex >= 0 && !n.disabled && n.getClientRects().length).length);
const checked = group => group.evaluate(g => [...g.querySelectorAll('[aria-checked="true"]')].map(n => n.textContent.trim()));
const selected = group => group.evaluate(g => [...g.querySelectorAll('[aria-selected="true"]')].map(n => n.querySelector(".ui-row-title").textContent));
// Enter in the focused field keeps the dialog open and the board as it was.
async function enterIsInert(page, dialog, what) {
  const before = await undo(page);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  assert.ok(await dialog.isVisible(), what + ": Enter keeps the dialog open");
  assert.equal(await undo(page), before, what + ": Enter changes nothing");
}
// ONLY=<words> runs the sections whose name holds them.
async function section(browser, name, run) {
  if (process.env.ONLY && !name.includes(process.env.ONLY)) return;
  const page = await openDemo(browser);
  try { await run(page); }
  catch (e) { e.message = name + ": " + e.message; throw e; }
  finally { await page.close(); }
  assert.deepEqual(page.errors, [], name + ": no page errors");
}

async function test(browser) {
  await section(browser, "Fanout options", async page => {
    const dialog = page.getByRole("dialog", {name: "Fanout options", exact: true});
    await act(page, "fanout"); await dialog.waitFor();
    assert.equal(await focused(page), "Scope", "focus starts on Scope");
    await enterIsInert(page, dialog, "Fanout");
    const before = await undo(page);
    await dialog.getByRole("button", {name: "Preview", exact: true}).click();
    await dialog.locator(".ar-log", {hasText: /^Preview: /}).waitFor();
    assert.equal(await undo(page), before, "Preview leaves the board alone");
    await dialog.getByRole("button", {name: "Fanout", exact: true}).click();
    await dialog.locator(".ar-log", {hasText: / fanned out with /}).waitFor();
    assert.ok(await dialog.isVisible(), "Fanout keeps the dialog open with its log");
    await page.keyboard.press("Escape");
    await dialog.waitFor({state: "detached"});
  });

  await section(browser, "Via stub report", async page => {
    const dialog = page.getByRole("dialog", {name: "Via stub report", exact: true});
    await act(page, "via-stubs"); await dialog.waitFor();
    assert.equal(await focused(page), "Limit without a rule", "focus starts on the limit");
    await enterIsInert(page, dialog, "Via stub report");
    assert.match(await status(dialog), /^5 vias · 0 with stubs · 0 over the limit · 0 back-drilled · board 1\.6 mm/);
    // A row's locate glyph shows on hover, focus and selection, so count the buttons themselves.
    assert.equal(await dialog.locator('.ui-row-actions[data-reveal] > button[aria-label^="Locate via "]').count(), 5, "a locate glyph per via");
    await dialog.getByRole("button", {name: "Back-drill all flagged", exact: true}).click();
    assert.equal(await status(dialog), "No via needs back-drilling.");
    await dialog.getByRole("checkbox", {name: "Only vias that need attention", exact: true}).check();
    await dialog.getByText("No via needs attention.", {exact: true}).waitFor();
    await dialog.getByRole("button", {name: "Close", exact: true}).click();
    await dialog.waitFor({state: "detached"});
  });

  await section(browser, "Auto place and Plan power planes", async page => {
    const place = page.getByRole("dialog", {name: "Auto place · Sensor board", exact: true});
    await act(page, "autoplace-proposal"); await place.waitFor();
    await place.getByRole("radio", {name: /^Balanced/}).waitFor();
    assert.equal(await focused(page), "Place", "focus starts on Place");
    await enterIsInert(page, place, "Auto place");
    const words = await status(place);
    assert.match(words, /stay in place; their copper is not moved\./, "the rip-up note in the user's words");
    assert.doesNotMatch(words, /rip_up/);
    assert.equal(await place.getByRole("button", {name: "Apply selected", exact: true}).isDisabled(), true, "nothing to apply when nothing moves");
    await place.getByRole("button", {name: "Compute", exact: true}).click();
    await page.waitForFunction(() => /footprints move/.test(document.querySelector("dialog[open] .ui-dialog-status")?.textContent || ""));
    assert.ok(await place.isVisible(), "Compute keeps the dialog open");
    // Alternatives: one tab stop; ArrowDown chooses the next alternative, as main's radio group did.
    const alternatives = place.getByRole("radiogroup", {name: "Alternatives", exact: true});
    assert.equal(await tabStops(alternatives), 1, "the alternatives are one tab stop");
    const [first] = await checked(alternatives);
    await alternatives.getByRole("radio", {checked: true}).focus();
    await page.keyboard.press("ArrowDown");
    const [next] = await checked(alternatives);
    assert.ok(next && next !== first, "ArrowDown chooses the next alternative: " + first + " → " + next);
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-checked")), "true", "the focus moves with the choice");
    const before = await undo(page);
    await place.getByRole("button", {name: "Cancel", exact: true}).click();
    await place.waitFor({state: "detached"});
    assert.equal(await undo(page), before, "Cancel leaves the board alone");

    const planes = page.getByRole("dialog", {name: "Plan power planes · Sensor board", exact: true});
    const pours = () => page.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "polygon").length);
    await act(page, "plan-power-planes"); await planes.waitFor();
    const boxes = planes.locator(".ui-section input[type=checkbox]:not(:disabled)");
    assert.equal(await boxes.count(), 2, "two pours proposed");
    for (const box of await boxes.all()) await box.uncheck();
    await planes.getByRole("button", {name: "Create pours", exact: true}).click();
    assert.equal(await status(planes), "Choose at least one pour.");
    await boxes.first().check();
    const n = await pours();
    await planes.getByRole("button", {name: "Create pours", exact: true}).click();
    await planes.waitFor({state: "detached"});
    assert.equal(await pours(), n + 1, "Create pours makes the one ticked pour");
  });

  await section(browser, "HDI via setup", async page => {
    const dialog = page.getByRole("dialog", {name: "HDI via setup · Sensor board", exact: true});
    await act(page, "hdi-setup"); await dialog.waitFor();
    assert.equal(await focused(page), "Construction", "focus starts on Construction");
    await enterIsInert(page, dialog, "HDI via setup");
    await dialog.getByLabel("Construction", {exact: true}).selectOption("1");
    assert.equal(await status(dialog), "This stack has too few copper layers for that build-up.");
    const before = await undo(page);
    await dialog.getByRole("button", {name: "Cancel", exact: true}).click();
    await dialog.waitFor({state: "detached"});
    assert.equal(await undo(page), before, "Cancel leaves the board alone");
    await act(page, "hdi-setup"); await dialog.waitFor();
    await dialog.getByRole("button", {name: "Apply", exact: true}).click();
    await dialog.waitFor({state: "detached"});
    assert.equal(await undo(page), before + 1, "Apply is one undo step");
  });

  await section(browser, "Autorouter", async page => {
    const dialog = page.getByRole("dialog", {name: "Autorouter · Sensor board", exact: true});
    await act(page, "autoroute-all"); await dialog.waitFor();
    await dialog.getByLabel("Engine", {exact: true}).focus();
    await enterIsInert(page, dialog, "Autorouter");
    // Scope: one tab stop; ArrowRight goes from All to Net, as main's scope tabs did.
    const scope = dialog.getByRole("radiogroup", {name: "Scope", exact: true});
    assert.equal(await tabStops(scope), 1, "the scope is one tab stop");
    await scope.getByRole("radio", {name: "All", exact: true}).focus();
    await page.keyboard.press("ArrowRight");
    assert.deepEqual(await checked(scope), ["Net"], "ArrowRight chooses Net");
    // The demo's nets are all routed: the list and the footer say so, and Route waits.
    const route = dialog.locator(".ui-dialog-actions [data-variant=primary]"), said = () => dialog.locator(".ui-dialog-status .ui-status-text").textContent();
    const why = async () => [await route.isDisabled(), await said()];
    assert.deepEqual(await why(), [true, "Nothing left to route."], "Route net says why it waits");
    await dialog.locator(".ui-empty", {hasText: "Nothing left to route."}).waitFor();
    // A chooser (the components; the demo's nets are all routed): one tab stop, ArrowDown selects the next row alone
    // and Shift+ArrowDown extends the run, as main's select-multiple did.
    await scope.getByRole("radio", {name: "Component", exact: true}).click();
    const parts = dialog.getByRole("listbox", {name: "Components", exact: true});
    assert.deepEqual(await why(), [true, "Choose at least one component."], "Route component says why it waits");
    assert.equal(await tabStops(parts), 1, "the chooser is one tab stop");
    const names = await parts.getByRole("option").evaluateAll(rows => rows.map(r => r.querySelector(".ui-row-title").textContent));
    assert.ok(names.length > 2, "the demo has parts");
    await parts.getByRole("option").first().focus();
    await page.keyboard.press("ArrowDown");
    assert.deepEqual(await selected(parts), [names[1]], "ArrowDown selects the next row alone");
    await page.keyboard.press("Shift+ArrowDown");
    assert.deepEqual(await selected(parts), [names[1], names[2]], "Shift+ArrowDown extends the run");
    assert.equal(await tabStops(parts), 1, "still one tab stop");
    await scope.getByRole("radio", {name: "All", exact: true}).click();
    assert.deepEqual(await why(), [true, "Nothing left to route. Clear Lock all pre-routes to route the board again."], "Route all says why it waits");
    await dialog.getByLabel("Lock all pre-routes").uncheck();
    assert.deepEqual(await why(), [false, "Ready."], "Route all may route an unlocked board again");
    for (const [engine, off] of [["v1", true], ["v2", false], ["v1", true]]) {
      await dialog.getByLabel("Engine", {exact: true}).selectOption(engine);
      assert.equal(await dialog.getByLabel("Teardrops (engine v2)").isDisabled(), off, "Teardrops are engine v2's: " + engine);
    }
    const before = await undo(page);
    await dialog.getByRole("button", {name: "Route all", exact: true}).click();
    await dialog.locator(".ar-log", {hasText: /Routing finished|Nothing to route/}).waitFor({timeout: 60000});
    assert.equal(await dialog.getByRole("button", {name: "Stop", exact: true}).isDisabled(), true, "Stop waits for a run");
    assert.ok(await undo(page) >= before, "Route all ran");
    await page.keyboard.press("Escape");
    await dialog.waitFor({state: "detached"});
  });

  for (const engine of ["v1", "v2"]) await section(browser, "Autorouter, a lost worker, " + engine, async page => {
    // The first worker of the route stops once it has said how far it is. The second one begins with the same phase.
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleAutorouter"); await WaffleLazy.need("WaffleAutorouterV2");
      const Native = globalThis.Worker, {preview} = WaffleAutorouterV2, {clear} = preview;
      const shown = () => { const bar = document.querySelector(".ar-progress .ui-progress"); return [bar.getAttribute("aria-valuenow"), "indeterminate" in bar.dataset, document.querySelector(".ar-dialog .ui-status-text").textContent.split(" ")[0]]; };
      globalThis.routeWorkers = []; globalThis.shownAtStart = []; preview.clear = () => { document.querySelector(".ar-log")?.append("(cleared)"); clear(); };
      globalThis.Worker = class extends Native {
        postMessage(message, ...rest) {
          if (message.work !== "route") { super.postMessage(message, ...rest); return; }
          routeWorkers.push(this); shownAtStart.push(shown());
          this.onmessage({data: {type: "progress", id: message.id, value: {phase: "Main routing", iteration: 3, routed: 7, total: 9, fraction: .8, landed: [{net: 999, segs: [[0, 1, 1, 5, 5]], vias: []}]}}});
          if (routeWorkers.length > 1) { super.postMessage(message, ...rest); return; }
          globalThis.shownBefore = [...shown(), preview.size];
          this.onerror(new ErrorEvent("error"));
        }
      };
    });
    await act(page, "autoroute-all");
    const dialog = page.getByRole("dialog", {name: /Autorouter/}), log = dialog.locator(".ar-log"), before = await undo(page);
    await dialog.getByLabel("Engine", {exact: true}).selectOption(engine);
    await dialog.getByLabel("Lock all pre-routes").uncheck();
    await dialog.getByRole("button", {name: "Route all", exact: true}).click();
    await log.filter({hasText: "Routing finished"}).waitFor({timeout: 60000});
    const lines = (await log.textContent()).split(/\d{1,2}:\d\d:\d\d(?:\s*[AP]M)?/).map(l => l.trim()), starts = lines.flatMap((l, k) => /^Starting /.test(l) ? [k] : []);
    assert.equal(starts.length, 2, "the log says that the route started again: " + lines.join(" | "));
    assert.ok(lines.slice(starts[0], starts[1]).some(l => l.startsWith("Main routing…")), "after the first had begun");
    assert.ok(lines[starts[1] + 1].startsWith("Main routing…"), "the phase of the second is told, though it is the one that the first was in");
    const before2 = await page.evaluate(() => shownBefore); assert.ok(before2[0] && !before2[1] && before2[2] === "Main", "how far the first is: " + before2);
    assert.deepEqual(await page.evaluate(() => shownAtStart), [[null, true, "Starting"], [null, true, "Starting"]], "each start says so, with no progress yet");
    if (engine === "v2") { assert.ok(lines.slice(starts[0], starts[1]).some(l => l.endsWith("(cleared)")), "what the lost one had drawn goes"); await dialog.getByRole("button", {name: "Accept", exact: true}).click(); }
    assert.equal(await undo(page), before + 1, "one undo step"); assert.equal(await page.evaluate(() => shownBefore[3]), engine === "v2" ? 1 : 0);
    await page.keyboard.press("Escape"); await dialog.waitFor({state: "detached"});
  });

  for (const engine of ["v1", "v2"]) await section(browser, "Autorouter, Stop and Close, " + engine, async page => {
    // A route that goes on for ever.
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleAutorouter"); await WaffleLazy.need("WaffleAutorouterV2");
      const Native = globalThis.Worker; globalThis.routeWorkers = [];
      globalThis.Worker = class extends Native {
        postMessage(message, ...rest) { if (message.work === "route") routeWorkers.push(this); else super.postMessage(message, ...rest); }
        terminate() { this.stopped = true; super.terminate(); }
      };
    });
    await act(page, "autoroute-all");
    const dialog = page.getByRole("dialog", {name: /Autorouter/}), before = await undo(page), route = dialog.getByRole("button", {name: "Route all", exact: true});
    const stopped = n => page.waitForFunction(n => routeWorkers.length === n && routeWorkers[n - 1].stopped, n, {timeout: 5000});
    await dialog.getByLabel("Engine", {exact: true}).selectOption(engine);
    await dialog.getByLabel("Lock all pre-routes").uncheck();
    await route.click(); await page.waitForFunction(() => routeWorkers.length === 1);
    await dialog.getByRole("button", {name: "Stop", exact: true}).click(); await stopped(1);
    await dialog.locator(".ar-log", {hasText: "Routing stopped. Nothing was changed."}).waitFor();
    await route.click(); await page.waitForFunction(() => routeWorkers.length === 2);
    await page.keyboard.press("Escape"); await dialog.waitFor({state: "detached"}); await stopped(2);
    assert.equal(await undo(page), before, "nothing was changed");
  });

  await section(browser, "Autorouter, picks and a proposal", async page => {
    await page.evaluate(() => { const h = WaffleNavHost, d = h.doc(); h.edit(() => { d.items = d.items.filter(i => i.kind !== "track" && i.kind !== "via"); }, "unroute", h.touchedAll); });
    await act(page, "autoroute-net");
    const dialog = page.getByRole("dialog", {name: /Autorouter/}), log = dialog.locator(".ar-log"), scope = name => dialog.getByRole("radio", {name, exact: true}).click();
    const nets = dialog.getByRole("listbox", {name: "Nets", exact: true}), wires = dialog.getByRole("listbox", {name: "Connections", exact: true});
    const phase = dialog.locator(".ui-dialog-status .ui-status-text");
    await dialog.getByLabel("Engine", {exact: true}).selectOption("v1");
    await nets.getByRole("option").first().click(); await page.keyboard.press("ControlOrMeta+a");
    const all = await selected(nets);
    assert.ok(all.length > 2, "the demo's nets are left to route");
    await scope("Connection");
    await wires.getByRole("option").first().click(); await wires.getByRole("option").last().click({modifiers: ["ControlOrMeta"]});
    const picked = await selected(wires), n = await wires.getByRole("option").count();
    // One component is routed: what is still left of the picks stays picked.
    await scope("Component");
    const parts = dialog.getByRole("listbox", {name: "Components", exact: true});
    await parts.getByRole("option").first().click();
    await dialog.getByRole("button", {name: "Route component", exact: true}).click();
    await log.filter({hasText: "Routing finished"}).waitFor({timeout: 60000});
    await scope("Connection");
    const left = await wires.getByRole("option").evaluateAll(rows => rows.map(r => r.querySelector(".ui-row-title").textContent));
    assert.ok(left.length && left.length < n, "some are routed: " + left.length + " of " + n);
    const still = picked.filter(w => left.includes(w));
    assert.ok(still.length); assert.deepEqual(await selected(wires), still, "the connections that are left stay picked");
    await scope("Net");
    assert.deepEqual(await selected(nets), await nets.locator(".ui-row-title").allTextContents(), "the nets that are left stay picked");
    // A proposal under review says that it is ready, and why Route waits.
    await scope("All"); await dialog.getByLabel("Engine", {exact: true}).selectOption("v2");
    await dialog.getByRole("button", {name: "Route all", exact: true}).click();
    await dialog.getByRole("button", {name: "Accept", exact: true}).waitFor({timeout: 60000});
    await scope("Connection"); await wires.getByRole("option").first().click(); await page.keyboard.press("Space");
    assert.equal(await phase.textContent(), "Proposal ready. Choose at least one connection.");
  });

  await section(browser, "Autorouter delayed engine", async page => {
    await page.evaluate(async () => {
      const lazy = WaffleLazy;
      await lazy.need("WaffleAutorouter");
      const ready = new Promise(resolve => { window.finishLoad = resolve; });
      window.WaffleLazy = {...lazy, need: name => name === "WaffleAutorouterV2" ? ready : lazy.need(name)};
      WaffleNavHost.act("autoroute-all");
    });
    const dialog = page.getByRole("dialog", {name: /Autorouter/});
    await dialog.getByLabel("Engine", {exact:true}).selectOption("v2");
    await dialog.getByLabel("Lock all pre-routes").uncheck();
    await dialog.getByRole("button", {name:"Route all", exact:true}).click();
    await page.keyboard.press("Escape");
    await dialog.waitFor({state:"detached"});
    assert.equal(await page.evaluate(async () => {
      let started = false;
      window.WaffleAutorouterV2 = {preview:{clear() {}}, start() { started = true; throw Error("Unexpected route"); }};
      window.finishLoad();
      await new Promise(resolve => setTimeout(resolve, 0));
      return started;
    }), false, "closing the dialog cancels the pending route");
  });

  await section(browser, "Via stack and Via templates", async page => {
    const via = await page.evaluate(async () => {
      const h = WaffleNavHost, v = h.doc().items.find(i => i.kind === "via");
      h.select([v.id]); await WaffleLazy.need("WaffleViaStackUI"); h.act("viaStack");
      return {id: v.id, net: v.net};
    });
    const stack = page.getByRole("dialog", {name: "Via stack · " + via.net, exact: true});
    await stack.waitFor();
    assert.equal(await focused(page), "Template", "focus starts on Template");
    await enterIsInert(page, stack, "Via stack");
    // Pad stack: one tab stop; the arrows move the mode, as main's radio group did.
    const modes = stack.getByRole("radiogroup", {name: "Pad stack mode", exact: true});
    assert.equal(await tabStops(modes), 1, "the pad stack mode is one tab stop");
    await modes.getByRole("radio", {name: "Simple", exact: true}).focus();
    await page.keyboard.press("ArrowRight");
    assert.deepEqual(await checked(modes), ["Top-Mid-Bot"], "ArrowRight chooses Top-Mid-Bot");
    assert.ok(await stack.getByRole("table", {name: "Pad per layer", exact: true}).isVisible(), "the per-layer table shows");
    await page.keyboard.press("ArrowLeft");
    assert.deepEqual(await checked(modes), ["Simple"], "ArrowLeft goes back to Simple");
    const drill = stack.getByRole("textbox", {name: "Drill", exact: true});
    await drill.fill("0.35"); await drill.press("Tab");
    await stack.getByRole("button", {name: "Apply", exact: true}).click();
    await stack.waitFor({state: "detached"});
    assert.equal(await page.evaluate(id => WaffleNavHost.doc().items.find(i => i.id === id).drill, via.id), 0.35, "Apply sets the drill");

    // A layer whose land is removed keeps none when another layer's land is resized,
    // and editing shape on a sparse full-stack row creates the row with its current diameter.
    await page.evaluate(id => {
      const h = WaffleNavHost, v = h.doc().items.find(i => i.id === id);
      h.edit(() => Object.assign(v, {stackMode: "full", padStack: {Bottom: {diameter: 0}}}));
      h.select([id]); h.act("viaStack");
    }, via.id);
    await stack.waitFor();
    assert.equal(await stack.getByRole("row", {name: /^Bottom/}).getByRole("cell").last().textContent(), "—", "a removed land has no ring");
    await stack.getByRole("combobox", {name: "Shape on Top", exact: true}).selectOption("rect");
    const top = stack.getByRole("textbox", {name: "Diameter on Top", exact: true});
    await top.fill("0.9"); await top.press("Tab");
    await stack.getByRole("button", {name: "Apply", exact: true}).click();
    await stack.waitFor({state: "detached"});
    assert.deepEqual(await page.evaluate(id => WaffleNavHost.doc().items.find(i => i.id === id).padStack, via.id), {Top: {diameter: 0.9, shape: "rect"}, Bottom: {diameter: 0}});

    // Save as template… asks for the name in Waffle's own dialog; the new template is the via's.
    await act(page, "viaStack"); await stack.waitFor();
    await stack.getByRole("button", {name: "Save as template…", exact: true}).click();
    const named = page.getByRole("dialog", {name: "Template name", exact: true});
    await named.getByRole("textbox").fill("Probe via");
    await page.keyboard.press("Enter");
    await named.waitFor({state: "detached"});
    assert.ok(await page.evaluate(() => WaffleNavHost.doc().viaTemplates.list.some(t => t.name === "Probe via")), "Save as template stores the named construction");
    await stack.getByRole("button", {name: "Cancel", exact: true}).click();
    await stack.waitFor({state: "detached"});

    const library = page.getByRole("dialog", {name: "Via templates · Sensor board", exact: true});
    await act(page, "viaTemplates"); await library.waitFor();
    await library.getByRole("button", {name: "New template", exact: true}).click();
    await library.getByRole("button", {name: "Cancel", exact: true}).click();
    const ask = page.getByRole("dialog", {name: "Discard the template changes?", exact: true});
    await ask.waitFor();
    await ask.getByRole("button", {name: "Cancel", exact: true}).click();
    await ask.waitFor({state: "detached"});
    assert.ok(await library.isVisible(), "Cancel asks before dropping a new template, and Cancel there keeps it");
    const before = await undo(page);
    await library.getByRole("treeitem", {name: /^New via/}).focus();
    await page.keyboard.press("Escape");
    await ask.getByRole("button", {name: "Discard", exact: true}).click();
    await library.waitFor({state: "detached"});
    assert.equal(await undo(page), before, "Escape asks as Cancel does, and Discard drops the template changes");
    await act(page, "viaTemplates"); await library.waitFor();
    await library.getByRole("button", {name: "New template", exact: true}).click();
    await library.getByRole("button", {name: "Save", exact: true}).click();
    await library.waitFor({state: "detached"});
    assert.equal(await undo(page), before + 1, "Save stores the templates in one step");
  });

  await section(browser, "Layer stack manager", async page => {
    const dialog = page.getByRole("dialog", {name: "Layer stack manager · Sensor board", exact: true});
    await act(page, "stackup"); await dialog.waitFor();
    assert.match(await focused(page), /Top Layer/, "focus starts on the selected layer's row");
    await dialog.getByLabel("Selected layer name", {exact: true}).focus();
    await enterIsInert(page, dialog, "Layer stack manager");
    for (const [tab, marker] of [["Via types", "Allow span"], ["Impedance", "No impedance profiles yet"], ["Board regions", "Bend lines"], ["Stackup", "Substack"]]) {
      await dialog.getByRole("tab", {name: tab, exact: true}).click();
      await dialog.getByText(marker, {exact: true}).first().waitFor();
    }
    // A single-ended profile: every column of its table shows at the dialog's size, with no sideways scroll.
    await dialog.getByRole("tab", {name: "Impedance", exact: true}).click();
    await dialog.getByRole("button", {name: "Add profile", exact: true}).click();
    await dialog.getByRole("table", {name: "Profile values per layer", exact: true}).getByText(/Ω$/).first().waitFor();
    const fit = await page.evaluate(() => {
      const d = document.querySelector("dialog[open]"), body = d.querySelector(".ui-dialog-body").getBoundingClientRect();
      const table = d.querySelector('table[aria-label="Profile values per layer"]');
      const heads = [...table.querySelectorAll("th")].map(th => [th.textContent, th.getBoundingClientRect().right <= body.right + 0.5]);
      return {heads, scroll: table.scrollWidth - table.clientWidth, bodyScroll: d.querySelector(".ui-dialog-body").scrollWidth - d.querySelector(".ui-dialog-body").clientWidth};
    });
    assert.deepEqual(fit.heads.map(h => h[0]), ["On", "Layer", "Width", "Z0", "Delay", "Loss"]);
    assert.deepEqual(fit.heads.filter(h => !h[1]), [], "every column ends inside the body");
    assert.equal(fit.scroll, 0, "the profile table needs no sideways scroll");
    assert.equal(fit.bodyScroll, 0, "the body needs no sideways scroll");
    // The widest profile fits too, with no layer or model cut; the arrows choose the layer whose references show below.
    const table = dialog.getByRole("table", {name: "Profile values per layer", exact: true});
    await dialog.getByLabel("Profile type", {exact: true}).selectOption("cpw-diff");
    await table.getByRole("columnheader", {name: "Ground gap", exact: true}).waitFor();
    assert.deepEqual(await table.evaluate(t => [t.scrollWidth - t.clientWidth, ...[...t.querySelectorAll(".ui-row-text > *")].filter(n => n.scrollWidth > n.clientWidth).map(n => n.textContent)]), [0], "nothing in the table is cut");
    await dialog.getByLabel("Reference below Top Layer", {exact: true}).waitFor();
    await table.locator("[aria-selected=true]").focus(); await page.keyboard.press("ArrowDown");
    assert.match(await focused(page), /Bottom Layer/, "the arrows choose the next layer");
    await dialog.getByLabel("Reference above Bottom Layer", {exact: true}).waitFor();
    assert.equal(await dialog.locator(".ui-manager-detail input[inputmode=decimal]").evaluateAll(all => all.filter(i => !i.closest(".ui-field-measure") && !/^Etch/.test(i.getAttribute("aria-label"))).length), 0, "the unit is in the field");
    await dialog.getByRole("tab", {name: "Stackup", exact: true}).click();
    // The selected dielectric's Dk field commits on Save stackup (a press on a cell edits it inline; Escape leaves
    // that edit with the row selected).
    const ask = page.getByRole("dialog", {name: "Discard the layer stack changes?", exact: true});
    await dialog.getByRole("cell", {name: "Dielectric 1", exact: true}).click();
    await page.keyboard.press("Escape");
    assert.equal(await dialog.getByLabel("Layer name", {exact: true}).count(), 0, "Escape leaves the inline edit");
    assert.equal(await ask.count(), 0, "that Escape stays in the table");
    const dk = dialog.getByLabel("Selected Dk", {exact: true});
    await dk.fill("4.2"); await dk.press("Tab");
    await dialog.getByRole("cell", {name: /^Top Layer/}).click();
    await page.keyboard.press("Escape");
    const thickness = dialog.getByLabel("Selected thickness in mm", {exact: true});
    await thickness.fill("0.07"); await thickness.press("Tab");
    // Escape and Cancel on a changed stack ask the same; answering no keeps the dialog.
    // (A tooltip takes the first Escape: the pointer rests on the title, which has none, and any tooltip goes.)
    await dialog.locator("h2").hover();
    await page.evaluate(() => WaffleTooltip.dismiss());
    await dialog.getByLabel("Selected layer name", {exact: true}).focus();
    await page.keyboard.press("Escape");
    for (const press of [null, () => dialog.getByRole("button", {name: "Cancel", exact: true}).click()]) {
      await press?.();
      await ask.getByRole("button", {name: "Cancel", exact: true}).click();
      await ask.waitFor({state: "detached"});
      assert.ok(await dialog.isVisible(), "the answer keeps the dialog");
    }
    const before = await undo(page);
    await dialog.getByRole("button", {name: "Save stackup", exact: true}).click();
    await dialog.waitFor({state: "detached"});
    assert.equal(await undo(page), before + 1, "Save stackup is one undo step");
    assert.deepEqual(await page.evaluate(() => {
      const st = WaffleNavHost.doc().stackup;
      return [st.layers.find(l => l.name === "Top Layer").thickness, st.layers.find(l => l.name === "Dielectric 1").dk, st.impedanceProfiles.length];
    }), [0.07, 4.2, 1], "Save stackup stores the thickness, the Dk and the profile");
    await act(page, "stackup"); await dialog.waitFor();
    await dialog.getByLabel("Selected thickness in mm", {exact: true}).fill("0.05");
    await dialog.getByLabel("Selected thickness in mm", {exact: true}).press("Tab");
    await dialog.getByRole("button", {name: "Cancel", exact: true}).click();
    await ask.getByRole("button", {name: "Discard", exact: true}).click();
    await dialog.waitFor({state: "detached"});
    assert.equal(await undo(page), before + 1, "Discard keeps the board");
  });

  await section(browser, "Layer stack manager, many impedance profiles", async page => {
    await page.evaluate(async () => {
      await WaffleLazy.need("WaffleStackupUI");
      const h = WaffleNavHost, stack = WaffleStackup.get(h.doc(), h.defs()); delete stack.derived;
      stack.impedanceProfiles = Array.from({length: 19}, (_, i) => ({id: "p" + i, name: "Profile " + (i + 1), type: "single", target: 40 + i, tolerance: 10, policy: "fab", layers: {Top: {enabled: true, etch: 0}}}));
      h.edit(() => { h.doc().stackup = stack; }, "profiles", [{doc: h.doc(), items: [], fields: true}]);
    });
    const dialog = page.getByRole("dialog", {name: /^Layer stack manager/});
    await act(page, "stackup"); await dialog.waitFor();
    await dialog.getByRole("tab", {name: "Impedance", exact: true}).click();
    const list = dialog.getByRole("listbox", {name: "Impedance profiles", exact: true}), rows = list.getByRole("option"), last = rows.last();
    assert.equal(await rows.count(), 19);
    // The list scrolls under its heading, whose text starts where the rows' does.
    const x = n => n.evaluate(n => { const r = document.createRange(); r.selectNodeContents(n); return r.getBoundingClientRect().left; });
    assert.equal(await x(rows.first().locator(".ui-row-title")), await x(dialog.locator(".ui-manager-side .ui-section-title")), "the rows' text starts under the heading's");
    await rows.first().hover(); await page.mouse.wheel(0, 4000);
    await page.waitForFunction(() => { const r = [...document.querySelectorAll('[aria-label="Impedance profiles"] [role=option]')].at(-1), b = r.getBoundingClientRect(); return r.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2)); });
    await last.click();
    const target = dialog.getByLabel("Target impedance in ohms", {exact: true});
    assert.equal(await target.inputValue(), "58", "the last profile is reached and chosen");
    assert.match(await focused(page), /^Profile 19/, "a press leaves the focus on the row");
    await page.keyboard.press("ArrowUp");
    assert.equal(await target.inputValue(), "57", "the arrows choose"); assert.match(await focused(page), /^Profile 18/);
    // An edit draws the tab again and the keyboard stays: Tab goes on to the next control, any other key stays.
    await target.fill("61"); await page.keyboard.press("Tab");
    await rows.nth(17).filter({hasText: "61 Ω"}).waitFor();
    assert.equal(await focused(page), "Tolerance in percent", "Tab after a new target");
    const stays = async (control, name, key) => { await control.focus(); await page.keyboard.press(key); await page.waitForTimeout(100); assert.equal(await focused(page), name, key + " on " + name); };
    const etch = dialog.getByLabel("Etch factor Top Layer", {exact: true});
    await etch.fill("3"); await stays(etch, "Etch factor Top Layer", "Enter");
    await stays(dialog.getByRole("checkbox", {name: "Use Bottom Layer", exact: true}), "Use Bottom Layer", "Space");
    await stays(dialog.getByRole("radiogroup", {name: "Impedance solver", exact: true}).getByRole("radio", {name: "Closed-form"}), "2D field solver", "ArrowRight");
    const del = dialog.getByRole("button", {name: "Delete profile", exact: true});
    for (let n = 19; n; n--) { assert.equal(await rows.count(), n); await del.press("Enter"); }
    assert.equal(await focused(page), "Add profile", "with the last profile gone");
  });

  await section(browser, "Layer stack manager, flex board", async page => {
    const dialog = page.getByRole("dialog", {name: "Layer stack manager · Sensor board", exact: true});
    const open = async tab => { await act(page, "stackup"); await dialog.waitFor(); if (tab) await dialog.getByRole("tab", {name: tab, exact: true}).click(); };
    const save = async () => { await dialog.getByRole("button", {name: "Save stackup", exact: true}).click(); await dialog.waitFor({state: "detached"}); };
    const press = name => dialog.getByRole("button", {name, exact: true}).click();
    const type = async (label, value, n = 0) => { const f = dialog.getByLabel(label, {exact: true}).nth(n); await f.fill(String(value)); await f.press("Tab"); };
    const stack = () => page.evaluate(() => JSON.parse(JSON.stringify(WaffleNavHost.doc().stackup ?? null)));
    const regionNames = () => dialog.getByRole("table", {name: "Board regions", exact: true}).getByLabel("Region name", {exact: true}).evaluateAll(f => f.map(x => x.value));
    const regionCount = n => page.waitForFunction(n => document.querySelectorAll('dialog[open] table[aria-label="Board regions"] tbody tr').length === n, n);
    const [x0, y0, x1, y1] = await page.evaluate(() => WaffleLazy.need("WaffleRigidFlex").then(RF => RF.geometry.box(WaffleNavHost.doc().outline)));
    const at = t => +(x0 + (x1 - x0) * t).toFixed(3), my = +((y0 + y1) / 2).toFixed(3), before = await undo(page), was = await stack();

    // An all-flex board: the main stack is marked, its layers stay until the command that changes them.
    await open();
    const flex = dialog.getByRole("checkbox", {name: "Flex substack", exact: true}), materials = dialog.getByRole("button", {name: "Replace the solder mask and dielectrics of the main stack with coverlay and polyimide", exact: true});
    assert.ok(await flex.isVisible(), "a board of one stack can be marked flex");
    assert.equal(await materials.isVisible(), false);
    await flex.check(); await save();
    const marked = await stack();
    assert.equal(marked.main.flex, true); assert.deepEqual(marked.layers.map(l => l.type), (was || await page.evaluate(() => WaffleStackup.preset(2))).layers.map(l => l.type), "marking the stack flex changes no layer");
    assert.equal(await page.evaluate(() => WaffleRigidFlex.regionsResolved(WaffleNavHost.doc(), WaffleNavHost.defs()).flexBoard), true);
    await open(); assert.ok(await flex.isChecked()); await materials.click(); await save();
    const flexed = await stack(), copper = s => s.layers.filter(l => l.key).map(l => [l.key, l.name, l.thickness]);
    assert.deepEqual(copper(flexed), copper(marked), "the copper layers stay");
    assert.ok(flexed.layers.some(l => l.type === "Coverlay") && flexed.layers.some(l => l.material === "Polyimide") && !flexed.layers.some(l => l.type === "Solder Mask"));

    // Three regions by coordinate, two of them merged again, a bend and a stiffener.
    await open("Board regions");
    await type("Split at X in mm", at(1 / 3)); await press("Split the regions crossed by a vertical line");
    await type("Split at X in mm", at(2 / 3)); await press("Split the regions crossed by a vertical line");
    await regionCount(3);
    await type("Split at X in mm", x1 + 50); await press("Split the regions crossed by a vertical line");
    assert.match(await status(dialog), /does not cross a board region/); assert.equal((await regionNames()).length, 3, "a refused split changes nothing");
    await dialog.getByRole("table", {name: "Board regions", exact: true}).locator("tbody tr").first().hover();
    await dialog.getByRole("table", {name: "Board regions", exact: true}).getByText("Merge with", {exact: true}).first().click();
    const choices = page.getByRole("menuitem"); await choices.first().waitFor();
    const other = await choices.first().textContent(); await choices.first().click();
    await regionCount(2); assert.ok(!(await regionNames()).includes(other), "the neighbour is merged into the row's region");
    const bendX = at(5 / 6);
    for (const [k, v] of Object.entries({X1: bendX, Y1: y0, X2: bendX, Y2: y1})) await type("Bend line " + k + " in mm", v);
    await press("Add bend");
    const radius = Number(await dialog.getByLabel("Inside bend radius", {exact: true}).inputValue());
    assert.ok(radius >= 1); assert.equal(await dialog.locator("td.stk-warn").count(), 0, "a new bend starts at a radius its region allows");
    await type("Bend zone width", 0.5);
    await dialog.getByText(/^Bend 1: a 0\.5 mm zone bends the board to an inside radius of [\d.]+ mm, not /).waitFor();
    await type("Inside bend radius", -2); await dialog.locator(".ui-dialog-status").getByText(/the inside radius must be more than 0/).waitFor();
    assert.equal(Number(await dialog.getByLabel("Inside bend radius", {exact: true}).inputValue()), radius, "a refused number gives way to the one kept");
    await type("Bend zone width", ""); await dialog.getByText(/zone bends the board/).waitFor({state: "detached"});
    await dialog.getByLabel("Bend name", {exact: true}).fill("Fold"); await page.keyboard.press("Tab"); await page.waitForTimeout(100);
    assert.equal(await page.evaluate(() => document.activeElement.getAttribute("aria-label")), "Bend angle", "Tab goes on to the next field");
    // Typing on at once in the next field, while the field before is still being applied, keeps both; an angle is kept as typed.
    for (const [width, order] of [[5, 2], [6, 3], [7, 4]]) {
      await dialog.getByLabel("Bend zone width", {exact: true}).fill(String(width)); await page.keyboard.press("Tab"); await page.keyboard.type(String(order)); await page.keyboard.press("Tab"); await page.waitForTimeout(100);
      assert.deepEqual([await dialog.getByLabel("Bend zone width", {exact: true}).inputValue(), await dialog.getByLabel("Fold order", {exact: true}).inputValue()], [String(width), String(order)]);
    }
    await type("Bend zone width", ""); await type("Fold order", ""); await type("Bend angle", 60); await page.waitForTimeout(100);
    assert.equal(await dialog.getByLabel("Bend angle", {exact: true}).inputValue(), "60");
    // An edit ended by a press on another control: the press counts, and coordinates typed so far stay.
    for (const [k, v] of Object.entries({X1: at(.1), Y1: my, X2: at(.3), Y2: y1})) await type("Stiffener " + k + " in mm", v);
    await dialog.getByLabel("Region name", {exact: true}).first().fill("Head");
    await dialog.getByLabel("Dynamic flexing", {exact: true}).click({delay: 90}); await page.waitForTimeout(100);
    assert.equal(await dialog.getByLabel("Dynamic flexing", {exact: true}).isChecked(), true); assert.equal((await regionNames())[0], "Head");
    await dialog.getByLabel("Dynamic flexing", {exact: true}).click(); await page.waitForTimeout(100);
    // One region at most stays flat.
    const flat = dialog.getByLabel(/ stays flat when the board folds$/);
    for (const n of [1, 0]) { await flat.nth(n).click(); await page.waitForTimeout(100); assert.deepEqual(await flat.evaluateAll(f => f.map(x => x.checked)), [n === 0, n === 1]); }
    if (process.env.SHOT) await page.screenshot({path: process.env.SHOT});
    await press("Add stiffener");
    await dialog.getByLabel("Side of Stiffener 1", {exact: true}).selectOption("Top");
    assert.equal(await dialog.getByLabel("Stiffener X1 in mm", {exact: true}).inputValue(), "", "an added shape clears its fields");
    await type("Stiffener thickness", 12); await dialog.locator(".ui-dialog-status").getByText(/thickness must be from 0\.001 mm to 10 mm/).waitFor();
    await type("Stiffener thickness", 0.3);
    await save();
    const saved = await stack();
    assert.deepEqual(saved.regions.map(r => !!r.fixed), [true, false]); assert.deepEqual([saved.bends.length, saved.bends[0].radius, saved.bends[0].width], [1, radius, 0]);
    assert.deepEqual(saved.stiffeners.map(s => [s.side, s.thickness, s.points.length]), [["Top", 0.3, 4]]);
    assert.equal(await undo(page), before + 3, "each save is one undo step");
    await page.evaluate(() => WaffleNavHost.act("undo")); assert.deepEqual(await stack(), flexed, "undo takes the whole save back");
    await page.evaluate(() => WaffleNavHost.act("redo")); assert.deepEqual(await stack(), saved, "redo puts it back");
    // Reopened, the dialog shows it, on the outline the board has by then.
    await page.evaluate(() => { const h = WaffleNavHost, d = h.doc(), top = Math.max(...d.outline.map(p => p[1])); h.edit(() => { d.outline = d.outline.map(([x, y]) => [x, y === top ? y + 5 : y]); }, undefined, [{doc: d, items: [], fields: ["outline"]}]); });
    await open("Board regions");
    assert.equal((await regionNames()).length, 2); assert.equal(await dialog.getByText(/^Regions cover/).count(), 0, "the regions follow the outline");
    assert.equal(await dialog.getByLabel("Stiffener name", {exact: true}).inputValue(), "Stiffener 1");
    await save();
    assert.equal(Math.max(...(await stack()).bends[0].a.concat((await stack()).bends[0].b).filter((_, i) => i % 2)), y1 + 5, "the bend reaches the new edge");
    // Saving what the dialog shows keeps the stiffener.
    assert.equal((await stack()).stiffeners.length, 1);
    // A stack from a file keeps what is drawn on the board, and says so.
    const drawn = await stack();
    await page.evaluate(() => { const h = WaffleNavHost, {layers} = WaffleStackup.preset(2);
      WaffleStackupUI.open({doc: h.doc(), project: h.project(), defs: h.defs(), edit: h.edit, info: h.info, importStackup: {stackup: {version: 1, layers}, warnings: ["First note.", "Second note."]}}); });
    await dialog.waitFor(); assert.match(await status(dialog), /regions, bend lines and stiffeners stay/);
    await dialog.getByText("First note. Second note.").waitFor(); await save();
    const kept = await stack();
    assert.deepEqual([kept.regions, kept.bends, kept.stiffeners], [drawn.regions, drawn.bends, drawn.stiffeners]); assert.ok(!kept.layers.some(l => l.type === "Coverlay"));
    // Merged into one region the bend still follows the outline, and a save keeps what a newer version wrote.
    await page.evaluate(() => { const st = WaffleNavHost.doc().stackup; Object.assign(st.main ||= {name: "Main", flex: false}, {tone: 1}); st.bends[0].tone = 2; WaffleStackup.touch(WaffleNavHost.doc()); });
    await open("Board regions"); assert.ok(await dialog.getByRole("columnheader", {name: "Minimum radius", exact: true}).isVisible());
    await press("Return to one region on the main stack"); await regionCount(1); await save();
    const merged = await stack();
    assert.deepEqual([merged.regions.length, merged.main.tone, merged.bends[0].tone], [1, 1, 2]);
    assert.equal(await page.evaluate(() => { const h = WaffleNavHost, d = structuredClone(h.doc()), top = Math.max(...d.outline.map(p => p[1])); d.outline = d.outline.map(([x, y]) => [x, y === top ? y + 3 : y]);
      const b = WaffleRigidFlex.regionsResolved(d, h.defs()).bends[0]; return Math.max(b.a[1], b.b[1]) - top; }), 3);
  });

  await section(browser, "Layer stack manager, rows that change under the table", async page => {
    const dialog = page.getByRole("dialog", {name: "Layer stack manager · Sensor board", exact: true}), rows = () => dialog.getByRole("table", {name: "Layer stack, top to bottom", exact: true}).locator("tbody tr");
    const menu = async (name, item) => { await dialog.getByRole("button", {name, exact: true}).click(); await page.getByRole("menuitem", {name: item, exact: true}).click(); };
    const names = async () => (await dialog.getByRole("table", {name: "Layer stack, top to bottom", exact: true}).locator(".stk-name-line").allTextContents()).map(s => s.trim());
    await act(page, "stackup"); await dialog.waitFor(); const start = await rows().count();
    // Every way the rows change shows the new ones: a preset, a new layer, a move, a deletion, a substack.
    await menu("Presets", "4 layers · 2 planes"); assert.equal(await rows().count(), start + 4); assert.match(await status(dialog), /^Applied the 4 layers/);
    await rows().last().click(); await menu("Add layer", "Stiffener"); assert.equal(await rows().count(), start + 5);
    await dialog.getByRole("button", {name: "Move the selected layer up", exact: true}).click(); assert.match((await names()).at(-2), /Stiffener/);
    await dialog.getByRole("button", {name: "Delete the selected layer", exact: true}).click(); assert.equal(await rows().count(), start + 4);
    assert.equal(await dialog.locator(".stk-via-svg rect").count() > 0, true, "the via spans are drawn beside them");
    // A flex substack takes the neighbouring copper in the middle.
    await dialog.getByRole("button", {name: "Add a flex substack sharing the two copper layers in the middle of the stack", exact: true}).click();
    assert.match(await status(dialog), /^Flex 1 added on GND and PWR\. It has 50 µm between them and the main stack \d{3,4} µm; make them equal\. Assign it to a region/);
    await menu("Presets", "Flex · 1 layer (Inner 1)"); assert.equal((await names()).filter(n => /GND|PWR/.test(n)).length, 1);
    await menu("Presets", "Flex · 2 layers (Inner 1, Inner 2)"); assert.equal((await names()).filter(n => /GND|PWR/.test(n)).length, 2);
  });

  await section(browser, "Layer stack manager, a flex region by the keyboard", async page => {
    const dialog = page.getByRole("dialog", {name: "Layer stack manager · Sensor board", exact: true}), field = name => dialog.getByLabel(name, {exact: true});
    const settle = () => page.waitForTimeout(120), type = async text => { await page.keyboard.type(String(text)); await page.keyboard.press("Tab"); };
    const [x0, y0, x1, y1] = await page.evaluate(() => WaffleLazy.need("WaffleRigidFlex").then(RF => RF.geometry.box(WaffleNavHost.doc().outline))), at = t => +(x0 + (x1 - x0) * t).toFixed(3);
    await act(page, "stackup"); await dialog.waitFor(); await dialog.getByRole("tab", {name: "Board regions", exact: true}).click();
    await field("Split at X in mm").focus(); await type(at(.5)); await page.keyboard.press("Enter"); await settle();
    // Nothing is flexible yet, so the way there is named and offered; two layers have none outside the flex.
    assert.match(await status(dialog), /choose New flex… below/);
    await dialog.getByRole("button", {name: "New flex…", exact: true}).focus(); await page.keyboard.press("Enter"); await settle();
    assert.match(await status(dialog), /^Flex 1 added on Top Layer and Bottom Layer\. It has 50 µm between them and the main stack \d{3,4} µm; make them equal\. The rigid parts then have no copper of their own; for that, start from 4 layers\./);
    await field("Substack of Board 2").selectOption("flex-1"); await settle();
    // Adding two bends in one go: the keyboard returns to the first field each time, not into the new row.
    await field("Bend line X1 in mm").focus();
    for (const t of [.7, .8]) { for (const v of [at(t), y0, at(t), y1]) await type(v); assert.equal(await focused(page), "Add bend"); await page.keyboard.press("Enter"); await settle(); assert.equal(await focused(page), "Bend line X1 in mm"); }
    assert.deepEqual(await field("Bend name").evaluateAll(f => f.map(x => x.value)), ["Bend 1", "Bend 2"]);
    assert.deepEqual(await field("Fold order").evaluateAll(f => f.map(x => x.value)), ["", ""]);
    // Edits that end with Tab or Enter keep their row, also when an earlier row goes or a name changes its neighbour's.
    await field("Region name").first().fill("Head"); await page.keyboard.press("Tab"); await settle(); assert.equal(await focused(page), "Substack of Head");
    await field("Fold order").nth(1).fill("2.5"); await page.keyboard.press("Tab"); await settle(); assert.match(await status(dialog), /Bend 2: the fold order must be a whole number from 1 to 99/);
    await dialog.getByRole("button", {name: "Remove bend Bend 1", exact: true}).focus(); await page.keyboard.press("Enter"); await settle(); assert.equal(await focused(page), "Remove bend Bend 2");
    // Back to one region: what stays is said.
    await dialog.getByRole("button", {name: "Return to one region on the main stack", exact: true}).click();
    assert.match(await status(dialog), /Its bend lines stay/); await dialog.getByText("Bend 2 lies in a rigid region, which does not bend.").waitFor();
  });

  await section(browser, "Place support components", async page => {
    const open = () => page.evaluate(async () => {
      const S = await WaffleLazy.need("WaffleSupportPlace"), h = WaffleNavHost, board = h.doc();
      const c2 = board.items.find(item => item.ref === "C2"), u1 = board.items.find(item => item.ref === "U1");
      const pad = h.defs().get(u1.def).footprint.pads[0];
      if (c2.x !== 45) h.edit(() => { c2.x = 45; S.setOverride(board, c2.id, {kind: "decoupling", ref: u1.ref, pin: pad.number}); }, "Move a decoupling capacitor off-board");
      h.act("place-support");
    });
    const card = page.getByRole("dialog", {name: "Place support components", exact: true});
    await open(); await card.waitFor();
    assert.equal(await card.locator(".ui-status-line").textContent(), "1 of 1 selected");
    assert.equal(await focused(page), "Place 1", "focus starts on Place");
    await page.keyboard.press("Escape");
    await card.waitFor({state: "detached"});
    await open(); await card.waitFor();
    await card.getByRole("checkbox", {name: "Place C2", exact: true}).uncheck();
    assert.equal(await card.getByRole("button", {name: "Place", exact: true}).isDisabled(), true, "nothing to place when nothing is ticked");
    await card.getByRole("checkbox", {name: "Place C2", exact: true}).check();
    const x = () => page.evaluate(() => WaffleNavHost.doc().items.find(i => i.ref === "C2").x);
    await card.getByRole("button", {name: "Place 1", exact: true}).click();
    await card.waitFor({state: "detached"});
    assert.notEqual(await x(), 45, "Place moves the capacitor next to its pin");
  });

  await section(browser, "Pours", async page => {
    await page.evaluate(async () => { await WaffleLazy.need("WafflePourManagerUI"); const h = WaffleNavHost, d = h.doc(); h.edit(() => d.items.push(WafflePolygonPour.make([[2, 2], [9, 2], [9, 9], [2, 9]], {id:"named", net:"", layer:"Top", name:"Named"})), undefined, h.touchedAll); });
    await act(page, "pour-manager");
    const panel = page.locator(".panel-pours"), captions = root => root.locator(".ui-prop-row > :first-child").allTextContents();
    await panel.getByRole("button", {name: "Repour all", exact: true}).click();
    await panel.locator(".pm-status", {hasText: /^Repoured 1 pour\.$/}).waitFor();
    assert.match(await panel.getByRole("option", {name: /Named/}).textContent(), /refilled [^()]+$/, "no timing in the row");
    await panel.getByRole("option", {name: /Named/}).click();
    const names = await captions(panel);
    assert.ok(names.length > 8, "the panel's settings are library rows");
    assert.equal(await panel.locator("input[inputmode=decimal]").evaluateAll(all => all.filter(i => !i.closest(".ui-field-measure")).length), 0, "the unit is in the field");
    await panel.getByRole("button", {name: "More actions for Named", exact: true}).click();
    await page.getByRole("menuitem", {name: "Properties…", exact: true}).click();
    const win = page.getByRole("dialog", {name: "Polygon pour", exact: true}); await win.waitFor();
    const inWindow = new Set([...await captions(win), ...await win.locator(".ui-checkbox-row").allTextContents()].map(s => s.trim()));
    assert.deepEqual(names.filter(n => n !== "Locked" && !inWindow.has(n)), [], "a setting has one name in the panel and the window");
    assert.doesNotMatch(await win.locator(".pp-status").textContent(), / ms/);
    // The settings are taller than the window here: the focus starts on the first of them, not on the body that scrolls.
    assert.ok(await win.locator(".ui-dialog-body").evaluate(b => b.scrollHeight > b.clientHeight), "the body scrolls");
    assert.equal(await win.locator("input").first().evaluate(i => i === document.activeElement && i.value), "Named", "the window starts on Name");
    await win.getByRole("button", {name: "Cancel", exact: true}).click();
    // A value that is refused is named as the setting is, and is no internal error.
    const neck = panel.getByLabel("Min neck width", {exact: true});
    await neck.fill("6"); await neck.press("Enter");
    await panel.locator(".pm-status", {hasText: /^Min neck width needs a width up to 5 mm\.$/}).waitFor();
    assert.doesNotMatch(await page.evaluate(() => WaffleNavHost.lastInfo()), /Internal error/);
  });

  await section(browser, "Fab profiles", async page => {
    const win = page.getByRole("dialog", {name: /^Fab profiles · /});
    await page.evaluate(async () => {
      const F = await WaffleLazy.need("WaffleFabProfiles"), h = WaffleNavHost;
      h.edit(() => F.install(h.doc(), F.applyProfile(h.doc(), "oshpark-2l", {project: h.project()}), h.project()), "profile", [{doc: h.doc(), items: [], fields: true}]);
    });
    // A profile with no DFM limits of its own: whose limits the check used stands with the result, for as long as it does.
    await act(page, "fab-preset");
    await win.getByRole("button", {name: "DFM check", exact: true}).click();
    await page.waitForFunction(() => /^DFM: /.test(WaffleNavHost.lastInfo()));
    const limits = /Waffle has no DFM limits for OSH Park 2-layer, the fab profile of Sensor board\. The board was checked against JLCPCB .+ instead\./;
    assert.match(await page.evaluate(() => WaffleNavHost.lastInfo()), limits);
    const notice = page.locator(".msg-notice");
    assert.match(await notice.textContent(), limits);
    assert.equal(await notice.getByRole("button").count(), 0, "the notice is on the fab's limits, not on DRC");
    await page.evaluate(() => WaffleMessages.open(null, {view: "problems", domain: null, fab: false}));
    assert.match(await notice.textContent(), limits, "also beside every problem");
    await page.evaluate(() => WaffleMessages.close());
    // A board with only the fab profile of a preset, as an older version stored it, shows which one is in use.
    const stored = await page.evaluate(() => JSON.stringify(WaffleNavHost.doc().fabProfile));
    await page.evaluate(() => { WaffleNavHost.doc().fabProfile = {id: "jlcpcb-4l"}; });
    await act(page, "fab-preset");
    const used = win.locator(".ui-manager-side").getByRole("option").filter({has: page.locator(".ui-badge", {hasText: "Applied"})});
    await used.waitFor(); assert.match(await used.textContent(), /JLCPCB 4-layer/);
    await win.getByRole("button", {name: "Cancel", exact: true}).click();
    await page.evaluate(stored => { WaffleNavHost.doc().fabProfile = JSON.parse(stored); }, stored);
    // Both commands open the one window: the list, the file actions and the changes.
    for (const command of ["fab-preset", "fabProfiles"]) {
      await act(page, command);
      await win.getByRole("table", {name: "Rule changes", exact: true}).waitFor();
      for (const name of ["Save current rules…", "Import…", "Export…", "Delete…", "DFM check", /^(?:Apply profile|Applied)$/]) assert.equal(await win.getByRole("button", {name, exact: true}).count(), 1, command + ": " + name);
      if (command === "fab-preset") await win.getByRole("button", {name: "Cancel", exact: true}).click();
    }
    // What stands above the comparison says what its rows say, and every column fits.
    const rows = win.locator(".ui-manager-side").getByRole("option"), seen = {meets: 0, not: 0};
    // A profile of the board's own rules is one that it meets.
    await win.getByRole("button", {name: "Save current rules…", exact: true}).click();
    await page.keyboard.press("Enter");
    await rows.filter({hasText: "Sensor board rules"}).waitFor();
    for (let i = 0; i < await rows.count(); i++) {
      await rows.nth(i).click();
      const name = await rows.nth(i).locator(".ui-row-title").textContent();
      const found = await win.evaluate(d => {
        const s = [...d.querySelectorAll(".ui-manager-detail .ui-section")].find(s => s.querySelector(".ui-section-title").textContent === "Compared with the board");
        const detail = d.querySelector(".ui-manager-detail"), edge = detail.getBoundingClientRect().right;
        if (!s) return null;
        return {meets: /The board meets this profile/.test(s.textContent), title: s.querySelector(".ui-notice-title")?.textContent, items: s.querySelectorAll(".ui-notice li").length,
          bad: [...s.querySelectorAll("tbody .ui-badge")].filter(b => b.textContent !== "OK").length,
          past: [...s.querySelectorAll("th:last-child,td:last-child .ui-badge")].filter(n => n.getBoundingClientRect().right > edge).length};
      });
      if (!found) continue;
      seen[found.meets ? "meets" : "not"]++;
      assert.equal(found.past, 0, name + ": the Status column is in view");
      if (found.meets) assert.equal(found.bad, 0, name + ": \"meets\" above a row that is not OK");
      else assert.ok(found.title && found.items, name + ": what was found is named");
    }
    assert.ok(seen.meets && seen.not, JSON.stringify(seen));
    // Leaving the layer stack out says so in what is applied.
    await rows.filter({hasText: "JLCPCB 4-layer ("}).click();
    assert.match(await win.locator(".ui-dialog-actions").textContent(), /layer stack/);
    await win.getByRole("checkbox", {name: /Change the layer stack/}).uncheck();
    assert.doesNotMatch(await win.locator(".ui-dialog-actions").textContent(), /layer stack/);
    await win.getByRole("button", {name: "Apply profile", exact: true}).click();
    await win.waitFor({state: "hidden"});
    assert.deepEqual(await page.evaluate(() => { const d = WaffleNavHost.doc(); return [d.fabPreset.id, d.fabProfile.id, WaffleStackup.copperLayers(d, WaffleNavHost.defs()).length]; }), ["jlcpcb-4l", "jlcpcb-4l", 2]);
  });

  await section(browser, "Board shape", async page => {
    await act(page, "board-shape");
    const tool = page.locator("[data-tool-surface=board-shape]"), stages = new Set(), names = new Set();
    for (const tab of ["Define from selection", "Dimensions and corners", "Cutouts", "Board wizard", "Import DXF", "Export DXF"]) {
      await tool.getByRole("tab", {name: tab, exact: true}).click();
      const panel = tool.getByRole("tabpanel", {name: tab, exact: true});
      await panel.locator(".bsh-cad-frame").waitFor();
      stages.add(await panel.locator(".bsh-cad-frame").evaluate(node => { const b = node.getBoundingClientRect(); return [b.top, b.bottom].map(Math.round).join("–"); }));
      for (const name of await panel.locator(".ui-prop-row > :first-child").evaluateAll(names => names.map(n => n.textContent).filter(n => /[XY]$/.test(n)))) names.add(name);
      assert.equal(await panel.locator("[role=switch]").count(), 0, tab + ": a setting a button applies is a checkbox");
      const button = await tool.locator(".bsh-primary").isVisible();
      assert.equal(await tool.locator(".bsh-message").textContent(), button ? "" : "Changes apply at once.", tab + ": the footer");
    }
    assert.deepEqual([...stages].length, 1, "the preview has one size on every tab: " + [...stages].join(", "));
    // X and Y alone are the typed board origin's.
    assert.deepEqual([...names].sort(), ["Lower-left X", "Lower-left Y", "X", "Y"], "the lower-left corner has one name");
  });

  await section(browser, "Panelize", async page => {
    await act(page, "panelize");
    const tool = page.locator(".panel-dialog");
    await tool.locator(".panel-form").waitFor();
    const rows = () => page.evaluate(() => WaffleNavHost.doc().panel?.rows);
    // The board tools share one caption column, and a check says all it found in one notice.
    assert.equal(await tool.locator(".ui-prop-row", {hasText: "Column gap"}).first().evaluate(row => getComputedStyle(row).gridTemplateColumns.split(" ")[0]), "120px", "the caption column");
    const check = tool.locator(".ui-section", {hasText: "Panel check"});
    assert.equal(await check.locator(".ui-notice").count(), 1, "one notice");
    const n = await rows();
    await tool.getByRole("button", {name: "Increase Rows", exact: true}).click();
    await page.waitForFunction(n => WaffleNavHost.doc().panel?.rows === n + 1, n);
    await tool.getByRole("button", {name: "Export", exact: true}).click();
    for (const label of ["Panel drawing (SVG)…", "Order notes (.txt)…", "3D model (STEP)…"]) await page.getByRole("menuitem", {name: label}).waitFor();
    await page.keyboard.press("Escape");
    // Export fab ZIP… hands the panel's fab ZIP to the file exporter: the members are the build's files.
    await page.evaluate(() => { globalThis.WaffleIO.exportFile = async (name, data) => { globalThis.exported = {name, data}; return true; }; });
    await tool.getByRole("button", {name: "Export fab ZIP…", exact: true}).click();
    await page.waitForFunction(() => globalThis.exported);
    const zip = await page.evaluate(() => {
      const {name, data} = globalThis.exported, bytes = new Uint8Array(data), view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength), members = [];
      for (let i = 0; i + 30 <= bytes.length;) {
        if (view.getUint32(i, true) !== 0x04034b50) break;
        const size = view.getUint32(i + 18, true), nameLength = view.getUint16(i + 26, true), extra = view.getUint16(i + 28, true);
        members.push(new TextDecoder().decode(bytes.subarray(i + 30, i + 30 + nameLength)));
        i += 30 + nameLength + extra + size;
      }
      const built = WafflePanel.build(WaffleNavHost.project(), WaffleNavHost.doc(), {date: new Date()});
      return {name, built: built.name, members, files: built.files.map(f => f.name)};
    });
    assert.equal(zip.name, zip.built, "the ZIP takes the build's name");
    assert.ok(zip.members.length > 0, "the ZIP has members");
    assert.deepEqual(zip.members, zip.files, "the ZIP holds the build's files");
    assert.match(await tool.locator(".ui-status-text").textContent(), /^Exported /, "the status says it exported");
    // One board of the panel is flipped over from its cell, and back with one undo.
    const cells = () => page.evaluate(() => WaffleNavHost.doc().panel.cells), first = tool.locator('.pv-board[data-cell="0,0"]');
    await first.focus(); await page.keyboard.press("Enter");
    const flip = tool.getByRole("switch", {name: "Flipped (bottom side up)", exact: true});
    await flip.focus(); await page.keyboard.press("Space");
    await page.waitForFunction(() => WaffleNavHost.doc().panel.cells?.["0,0"]?.mirror === true);
    assert.match(await first.getAttribute("aria-label"), /, flipped$/);
    assert.match(await first.getAttribute("class"), /\bis-flipped\b/);
    assert.deepEqual([await first.locator("text").allTextContents(), await flip.isChecked()], [["1", "flipped"], true]);
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await page.waitForFunction(() => !WaffleNavHost.doc().panel.cells?.["0,0"]);
    assert.equal(await flip.isChecked(), false);
    await flip.check(); assert.deepEqual((await cells())["0,0"], {mirror: true});
    await flip.uncheck(); assert.equal((await cells())?.["0,0"], undefined, "a cell with nothing set is not kept");
    const emptySwitch = tool.getByRole("switch", {name: "Leave this cell empty", exact: true});
    await emptySwitch.check();
    assert.equal(await flip.isDisabled(), true, "skipping a cell disables Flipped switch");
    await emptySwitch.uncheck();
    assert.equal(await flip.isDisabled(), false, "un-skipping a cell re-enables Flipped switch");
    // The separation is that of every gap: one set for a single gap goes.
    await page.evaluate(() => { const H = WaffleNavHost, d = H.doc(); H.edit(() => { d.panel = {...d.panel, cuts: {"y:0": "vscore"}}; }, undefined, [{doc: d, items: [], fields: ["panel"]}]); });
    await tool.getByText("V-score", {exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.doc().panel.separation === "vscore");
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().panel.cuts), undefined);
  });
}

module.exports = test;
if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})})
    .then(async browser => { try { await test(browser); console.log("ok - pcb-tools dialogs"); } finally { await browser.close(); } })
    .catch(e => { console.error(e); process.exit(1); });
}
