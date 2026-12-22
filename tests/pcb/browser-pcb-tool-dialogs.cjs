"use strict";
// The pcb-tools dialogs on the one builder, through the real app: each one's main action does its work and its other
// buttons do theirs, Enter in a field leaves the board alone (as on main, where none had a default action), and
// Escape closes (the Layer stack manager asks first when its stack changed; Via templates drops its changes, as
// both did on main). Run: node tests/pcb/browser-pcb-tool-dialogs.cjs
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
    await dialog.getByRole("button", {name: "Route net", exact: true}).click();
    await dialog.locator(".ar-log", {hasText: "Choose at least one net."}).waitFor();
    // A chooser (the components; the demo's nets are all routed): one tab stop, ArrowDown selects the next row alone
    // and Shift+ArrowDown extends the run, as main's select-multiple did.
    await scope.getByRole("radio", {name: "Component", exact: true}).click();
    const parts = dialog.getByRole("listbox", {name: "Components", exact: true});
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
    const before = await undo(page);
    await dialog.getByRole("button", {name: "Route all", exact: true}).click();
    await dialog.locator(".ar-log", {hasText: /Routing finished|Nothing to route/}).waitFor({timeout: 60000});
    assert.equal(await dialog.getByRole("button", {name: "Stop", exact: true}).isDisabled(), true, "Stop waits for a run");
    assert.ok(await undo(page) >= before, "Route all ran");
    await page.keyboard.press("Escape");
    await dialog.waitFor({state: "detached"});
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

    const library = page.getByRole("dialog", {name: "Via templates · Sensor board", exact: true});
    await act(page, "viaTemplates"); await library.waitFor();
    await library.getByRole("button", {name: "New template", exact: true}).click();
    await library.getByRole("button", {name: "Cancel", exact: true}).click();
    const ask = page.getByRole("dialog", {name: "Discard changes", exact: true});
    await ask.waitFor();
    await ask.getByRole("button", {name: "Cancel", exact: true}).click();
    await ask.waitFor({state: "detached"});
    assert.ok(await library.isVisible(), "Cancel asks before dropping a new template, and Cancel there keeps it");
    const before = await undo(page);
    await library.getByRole("treeitem", {name: /^New via/}).focus();
    await page.keyboard.press("Escape");
    await library.waitFor({state: "detached"});
    assert.equal(await undo(page), before, "Escape drops the template changes without asking, as on main");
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
    assert.deepEqual(fit.heads.map(h => h[0]), ["On", "Layer", "Reference above", "Reference below", "Width", "Etch E", "Z0", "εeff", "Delay", "Loss @1 GHz", "Model"]);
    assert.deepEqual(fit.heads.filter(h => !h[1]), [], "every column ends inside the body");
    assert.equal(fit.scroll, 0, "the profile table needs no sideways scroll");
    assert.equal(fit.bodyScroll, 0, "the body needs no sideways scroll");
    await dialog.getByRole("tab", {name: "Stackup", exact: true}).click();
    // The selected dielectric's Dk field commits on Save stackup (a press on a cell edits it inline; Escape leaves
    // that edit with the row selected).
    await page.evaluate(() => { globalThis.asked = false; globalThis.confirm = () => (globalThis.asked = true, false); });
    await dialog.getByRole("cell", {name: "Dielectric 1", exact: true}).click();
    await page.keyboard.press("Escape");
    assert.equal(await dialog.getByLabel("Layer name", {exact: true}).count(), 0, "Escape leaves the inline edit");
    assert.equal(await page.evaluate(() => globalThis.asked), false, "that Escape stays in the table");
    const dk = dialog.getByLabel("Selected Dk", {exact: true});
    await dk.fill("4.2"); await dk.press("Tab");
    await dialog.getByRole("cell", {name: /^Top Layer/}).click();
    await page.keyboard.press("Escape");
    const thickness = dialog.getByLabel("Selected thickness in mm", {exact: true});
    await thickness.fill("0.07"); await thickness.press("Tab");
    // Escape on a changed stack asks; answering no keeps the dialog.
    // (A tooltip takes the first Escape: the pointer rests on the title, which has none, and any tooltip goes.)
    await dialog.locator("h2").hover();
    await page.evaluate(() => WaffleTooltip.dismiss());
    await dialog.getByLabel("Selected layer name", {exact: true}).focus();
    await page.keyboard.press("Escape");
    assert.equal(await page.evaluate(() => globalThis.asked), true, "Escape asks before dropping the changes");
    assert.ok(await dialog.isVisible(), "the answer keeps the dialog");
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
    await page.evaluate(() => { globalThis.asked = false; });
    await dialog.getByRole("button", {name: "Cancel", exact: true}).click();
    await dialog.waitFor({state: "detached"});
    assert.equal(await page.evaluate(() => globalThis.asked), false, "Cancel closes at once, as on main");
    assert.equal(await undo(page), before + 1, "Cancel keeps the board");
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

  await section(browser, "Panelize", async page => {
    await act(page, "panelize");
    const tool = page.locator(".panel-dialog");
    await tool.locator(".panel-form").waitFor();
    const rows = () => page.evaluate(() => WaffleNavHost.doc().panel?.rows);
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
  });
}

module.exports = test;
if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})})
    .then(async browser => { try { await test(browser); console.log("ok - pcb-tools dialogs"); } finally { await browser.close(); } })
    .catch(e => { console.error(e); process.exit(1); });
}
