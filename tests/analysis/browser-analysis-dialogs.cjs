"use strict";
// The analysis dialogs and tools do their job through their real controls (the migration onto the one builder):
// the VS Code keybinding import honours "Skip bindings that conflict", Component stress's "Only issues" filters
// its results, the paused Simulate dialog's primary resumes extensions, and the PDN analyser's "Analyse all
// rails" analyses. Run: node tests/analysis/browser-analysis-dialogs.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

module.exports = async function analysisDialogs(browser) {
  const page = await browser.newPage({viewport: {width: 1280, height: 800}, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(10000);
  const dialog = name => page.getByRole("dialog", {name, exact: true});
  try {
    await page.goto(pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.locator("#doc-name", {hasText: "Sensor board"}).waitFor();

    // 1. Import VS Code keybindings: a conflicting binding is skipped while the box is ticked, added once it is not.
    await page.evaluate(() => WaffleNavHost.act("import-vscode-keybindings"));
    const keys = dialog("Import VS Code keybindings");
    const json = JSON.stringify([{key: "ctrl+shift+p", command: "workbench.action.files.save"}]);
    await keys.getByRole("textbox", {name: "VS Code keybindings JSON"}).fill(json);
    await keys.getByRole("table").getByText("Conflict", {exact: true}).waitFor();
    const conflict = await page.evaluate(json => WaffleVSCode.planKeybindings(json).rows.find(r => r.status === "conflict"), json);
    assert.ok(conflict, "the binding conflicts with an existing Waffle key");
    const bound = () => page.evaluate(({command, key}) => WaffleKeymap.bindingsFor(command).some(b => b.key === key), {command: conflict.command, key: conflict.atrium});
    assert.equal(await bound(), false);
    const skip = keys.getByRole("checkbox", {name: "Skip bindings that conflict with an existing Waffle key"});
    assert.equal(await skip.isChecked(), true, "skipping conflicts is on by default");
    await keys.getByRole("button", {name: "Import", exact: true}).click();
    await keys.locator(".ui-dialog-status").getByText(/0 applied, 1 skipped/).waitFor();
    assert.equal(await bound(), false, "Import skips the conflicting binding while the box is ticked");
    await skip.uncheck();
    await keys.getByRole("button", {name: "Import", exact: true}).click();
    await keys.locator(".ui-dialog-status").getByText(/1 applied, 0 skipped/).waitFor();
    assert.equal(await bound(), true, "Import adds the conflicting binding once skipping is off");
    await keys.getByRole("button", {name: "Close", exact: true}).click();
    await keys.waitFor({state: "detached"});

    // 2. Component stress: Only issues leaves the rows that need attention.
    await page.evaluate(async () => { await WaffleLazy.need("WaffleStress"); WaffleNavHost.act("component-stress"); });
    const stress = dialog("Component stress"), rows = stress.locator(".stress-table tbody tr");
    await rows.first().waitFor();
    // The demo's nets have no voltage in their names, so nothing is within its rating until the voltages are given.
    const badge = text => rows.filter({has: page.locator(".ui-badge", {hasText: text})});
    assert.equal(await badge(/^OK$/).count(), 0, "no part is called fine at a voltage that nobody gave");
    await stress.getByText("Net voltages", {exact: true}).click();
    for (const net of ["VIN", "FILTER", "BUF", "VOUT"]) {
      const volts = stress.getByLabel("Voltage of " + net, {exact: true});
      await volts.fill("3.3");
      await volts.press("Tab");
    }
    await badge(/^OK$/).nth(1).waitFor();
    const all = await rows.count(), oks = await rows.filter({has: page.locator(".ui-badge", {hasText: /^OK$/})}).count();
    assert.ok(oks > 0 && oks < all, `the demo board has OK rows and rows that need attention (${oks} of ${all})`);
    await stress.getByRole("checkbox", {name: "Only issues", exact: true}).check();
    await page.waitForFunction(n => document.querySelectorAll(".stress-table tbody tr").length === n, all - oks);
    assert.equal(await rows.filter({has: page.locator(".ui-badge", {hasText: /^OK$/})}).count(), 0, "Only issues hides the rows within their ratings");
    await stress.getByRole("checkbox", {name: "Only issues", exact: true}).uncheck();
    await page.waitForFunction(n => document.querySelectorAll(".stress-table tbody tr").length === n, all);
    await stress.getByRole("button", {name: "Close", exact: true}).click();
    await stress.waitFor({state: "detached"});

    // 3. Simulate while extensions are paused: the primary resumes them.
    await page.evaluate(async () => {
      const H = WaffleNavHost, ref = H.documentRefs().find(d => d.kind === "schematic");
      await H.selectDocument(ref.id);
      const X = await WaffleLazy.need("WaffleExtensions");
      await WaffleLazy.need("WaffleSimMenu");
      X.setSafeMode(true);
      H.act("simulate");
    });
    const paused = dialog("Resume extensions to simulate?");
    await paused.getByRole("button", {name: "Resume extensions", exact: true}).click();
    await paused.waitFor({state: "detached"});
    assert.equal(await page.evaluate(() => WaffleExtensions.safeMode), false, "Resume extensions resumes the extensions");
    await page.waitForFunction(() => document.activeElement.textContent === "New bench"); // the simulation tool opens with the focus in it

    // 4. PDN analyser: Analyse all rails analyses the board's rails.
    await page.evaluate(async () => {
      const H = WaffleNavHost, ref = H.documentRefs().find(d => d.kind === "pcb");
      await H.selectDocument(ref.id);
      await WaffleLazy.need("WafflePDNView");
      H.act("pdn-analysis");
    });
    const pdn = page.locator('[data-tool-surface="pdn"]');
    await pdn.getByRole("button", {name: "Analyse all rails", exact: true}).waitFor();
    assert.equal(await page.evaluate(() => WafflePDNView.state().result), null, "no rail is analysed before the press");
    await pdn.getByRole("button", {name: "Analyse all rails", exact: true}).click();
    await page.waitForFunction(() => WafflePDNView.state().result, null, {timeout: 30000});
    assert.ok(await page.evaluate(() => WafflePDNView.state().result), "the open rail has a result");

    // 5. A run that takes long: a spinner after a second, the progress row with Cancel after three, and Cancel ends it.
    await page.evaluate(() => { window.realWorker = Worker; window.ended = 0; Worker = class { postMessage() {} terminate() { window.ended++; } }; });
    const analyse = pdn.getByRole("button", {name: "Analyse", exact: true}), row = pdn.locator(".ui-progress-row"), said = pdn.locator(".ui-split-foot-start .ui-status-text");
    const before = await said.textContent(), cancel = pdn.getByRole("button", {name: "Cancel", exact: true}), focused = () => page.evaluate(() => document.activeElement.textContent), live = pdn.locator(".visually-hidden[role=status]");
    await analyse.focus(); await page.keyboard.press("Enter");
    assert.equal(await analyse.isDisabled(), true);
    assert.deepEqual([await said.textContent(), await pdn.locator(".ui-spinner").count(), await row.count()], [before, 0, 0], "nothing is shown at first");
    await pdn.locator(".ui-status-line .ui-spinner").waitFor();
    assert.equal(await row.count(), 0);
    const foot = pdn.locator(".ui-tool-foot"), footer = f => f.evaluate(n => [n.offsetHeight, [...n.querySelectorAll("button")].filter(b => b.checkVisibility({visibilityProperty: true})).map(b => b.textContent)]), [height, actions] = await footer(foot);
    await row.waitFor();
    assert.deepEqual(await footer(foot), [height, ["Cancel"]], "the row and Cancel take the place of the footer's buttons, at its height");
    assert.equal(await foot.evaluate(n => n.querySelector(".ui-progress-row").getBoundingClientRect().left - n.getBoundingClientRect().left - parseFloat(getComputedStyle(n).paddingLeft)), 0, "the row starts where the footer's content does");
    assert.equal(await row.locator(".ui-progress-value").textContent(), "0 of 2");
    assert.equal(await focused(), "Cancel", "the keyboard goes from the disabled Analyse to Cancel");
    assert.equal(await live.textContent(), await row.locator(".ui-progress-label").textContent() + "…", "the row is announced once");
    await page.keyboard.press("Enter");
    await pdn.getByText("Analysis cancelled.", {exact: true}).waitFor();
    assert.deepEqual([await row.count(), await pdn.locator(".ui-spinner").count(), await analyse.isDisabled(), await page.evaluate(() => window.ended)], [0, 0, false, 1], "Cancel ends the worker and puts the status line back");
    assert.deepEqual([await footer(foot), actions.length], [[height, actions], 4], "and the footer's buttons");
    assert.deepEqual([await focused(), await live.count()], ["Analyse", 0], "and gives the keyboard back to Analyse");
    await analyse.focus(); await page.keyboard.press("Enter");
    await pdn.locator(".ui-workspace-stage-hd").first().click(); // the user is elsewhere when the row appears
    await row.waitFor(); assert.notEqual(await focused(), "Cancel", "Cancel does not take the keyboard from elsewhere");
    await cancel.click(); await row.waitFor({state: "detached"}); assert.notEqual(await focused(), "Analyse");
    await page.evaluate(() => { Worker = window.realWorker; });
    await analyse.click();
    await pdn.getByText(/solved in/).waitFor({timeout: 30000});

    // 5b. A rail that cannot be planned: both buttons say why, and the run is over. A net added beside a rail with its id gets its own.
    const source = pdn.getByLabel("Source component", {exact: true}), had = await source.inputValue(), rail = await pdn.getByLabel("Power net", {exact: true}).inputValue();
    await source.selectOption("");
    for (const name of ["Analyse", "Analyse all rails"]) {
      await pdn.getByRole("button", {name, exact: true}).click();
      await pdn.getByText("Choose the source component for " + rail + ".", {exact: true}).waitFor();
      assert.deepEqual([await analyse.isDisabled(), await page.evaluate(() => WaffleTrace.openSpans().length)], [false, 0], name);
      await source.selectOption(had); await analyse.click(); await pdn.getByText(/solved in/).waitFor({timeout: 30000}); await source.selectOption("");
    }
    await source.selectOption(had);
    const ids = await page.evaluate(() => { const S = WafflePDNView.state().setup, used = S.nets.map(n => n.net), next = WafflePDN.nets(WaffleNavHost.doc(), WaffleNavHost.defs()).find(n => WafflePDN.isSupply(n) && !used.includes(n)); S.nets[0].id = "pdn-" + (next || "").replace(/[^\w.+-]/g, "_"); return S.nets[0].id; });
    await pdn.getByRole("button", {name: "Add net", exact: true}).click();
    const now = await page.evaluate(() => WafflePDNView.state().setup.nets.map(n => n.id));
    assert.deepEqual(now, [ids, ids + "-2"]);
    await pdn.getByRole("button", {name: "Remove", exact: true}).click(); await analyse.click(); await page.waitForFunction(() => WafflePDNView.state().result, null, {timeout: 30000});

    // 6. Another board whose rail has the same setup id does not show this board's result as its own.
    const boards = await page.evaluate(async () => {
      const H = WaffleNavHost, one = H.doc(), two = structuredClone(one); two.id = "second-board"; two.name = "Second";
      H.edit(() => { H.project().documents.push(two); }, "Copy board", H.touchedAll); await H.selectDocument(two.id); return [one.id, two.id];
    });
    assert.deepEqual(await page.evaluate(() => [WafflePDNView.state().result, WafflePDNView.state().setup.nets[0].id === WaffleNavHost.project().documents.find(d => d.kind === "pcb").pdn.nets[0].id]), [null, true]);
    await pdn.getByText("No DC solution yet").waitFor();
    await page.evaluate(id => WaffleNavHost.selectDocument(id), boards[0]);
    assert.ok(await page.evaluate(() => WafflePDNView.state().result), "the first board still has its result");

    // 7. A rail that cannot be solved is said first, as a warning, with the map and with the capacity check. The map's one solve has a moving bar.
    await page.evaluate(async () => {
      const H = WaffleNavHost, doc = H.doc(), saved = WafflePDN.read(doc); saved.nets[0].source.ref = "J9";
      H.edit(() => { WafflePDN.write(doc, saved); }, "PDN setup", H.touchedAll);
      await WaffleLazy.need("WaffleThermalView"); H.act("thermal-map");
    });
    const thermal = page.locator('[data-tool-surface="thermal"]'), status = thermal.locator(".ui-split-foot-start .ui-status-line"), map = thermal.getByRole("button", {name: "Analyse temperatures", exact: true});
    // Without any heat there is no map: the reason stands in its place, whole, until an input changes.
    await map.focus(); await page.keyboard.press("Enter"); await status.getByText("Not analysed.", {exact: true}).waitFor();
    assert.match(await thermal.locator(".ui-empty[data-centred]").textContent(), /No heat source: .* or include the PDN analyser's losses\./);
    assert.equal(await map.evaluate(b => b === document.activeElement), true, "the button keeps the focus");
    await page.evaluate(() => { const H = WaffleNavHost, doc = H.doc(), heated = {...WaffleThermal.read(doc), power: {[doc.items.find(i => i.kind === "part").ref]: .5}}; H.edit(() => { WaffleThermal.write(doc, heated); }, "Part power", H.touchedAll); });
    await thermal.getByText(/^Click Analyse temperatures/).waitFor();
    const net = await page.evaluate(() => WaffleNavHost.doc().pdn.nets[0].net);
    await page.evaluate(() => { Worker = class { postMessage() {} terminate() {} }; });
    await map.focus(); await page.keyboard.press("Enter"); await thermal.locator(".ui-progress-row").waitFor();
    assert.deepEqual([await thermal.locator(".ui-progress[data-indeterminate]").count(), await thermal.locator(".ui-progress-value").textContent()], [1, ""], "one solve has no part done to show");
    const thermalFoot = thermal.locator(".ui-tool-foot");
    await thermal.getByRole("tab", {name: /Current capacity/}).click(); // draws the footer's buttons again
    assert.deepEqual((await footer(thermalFoot))[1], ["Cancel"], "the row stays through a change of tab");
    await thermal.getByRole("tab", {name: "Temperature rise map"}).click();
    await thermalFoot.getByRole("button", {name: "Cancel", exact: true}).focus(); await page.keyboard.press("Enter"); await thermal.getByText("Analysis cancelled.", {exact: true}).waitFor();
    await page.evaluate(() => { Worker = window.realWorker; });
    const messages = group => page.evaluate(group => WaffleMessages.messages().filter(m => m.group === group).map(m => m.class + ": " + m.text), group);
    for (const [button, group] of [["Analyse temperatures", "Thermal"], ["Analyse current capacity", "Current capacity"]]) {
      if (group !== "Thermal") await thermal.getByRole("tab", {name: /Current capacity/}).click();
      await thermal.getByRole("button", {name: button, exact: true}).focus(); await page.keyboard.press("Enter");
      await status.getByText(RegExp("^1 rail not solved: " + net + " · ")).waitFor({timeout: 30000});
      assert.equal(await status.getAttribute("data-tone"), "warning");
      assert.ok((await messages(group)).includes("Warning: 1 rail not solved: " + net + ". No component J9 on the board. None of its current is counted."), group + " in Messages");
      assert.equal(await focused(), button, "the keyboard is back on the button, which was drawn again");
    }

    // 7b. A small board: two 1.5 A rails share the 1 mm GND track g, over what it may carry with both on. The whole table is in view as the panel opens, and a return net that no supply reaches is said.
    await page.evaluate(async () => {
      const H = WaffleNavHost, at = (ref, x, y, net) => ({id: ref, kind: "part", ref, def: "two-pads", value: "", x, y, angle: 0, layer: "Top", pinNets: {1: net, 2: "GND"}}), track = (id, net, width, points) => ({id, kind: "track", net, layer: "Top", width, points});
      const items = [at("J1", 10, 10, "5V"), at("U1", 60, 10, "5V"), at("J2", 10, 22, "3V3"), at("U2", 60, 22, "3V3"), track("s1", "5V", 3, [[10, 10], [60, 10]]), track("s2", "3V3", 3, [[10, 22], [60, 22]]),
        track("gl", "GND", 4, [[10, 16], [5, 16], [5, 28], [10, 28]]), track("gr", "GND", 4, [[60, 16], [65, 16], [65, 28], [60, 28]]), track("g", "GND", 1, [[10, 16], [60, 16]])];
      const pdn = WafflePDN.normalize({minPitch: .25, nets: [["5V", 5, "J1", "U1"], ["3V3", 3.3, "J2", "U2"]].map(([net, voltage, ref, load]) => ({net, voltage, source: {ref}, loads: [{ref: load, current: 1.5}], returnNet: "GND"}))});
      const board = {kind: "pcb", id: "two-rails", name: "Two rails", grid: .25, outline: [[0, 0], [70, 0], [70, 35], [0, 35]], notes: [], items, stackup: {version: 1, layers: WaffleStackup.build(["Signal", "Signal"]).layers}, pdn};
      H.edit(() => { H.project().library.push({id: "two-pads", name: "two-pads", footprint: {pads: [[0, 0], [0, 6], [6, 0]].map(([x, y], i) => ({number: String(i + 1), x, y, w: 2, h: 2, shape: "rect"})), shapes: []}}); H.project().documents.push(board); }, "Board", H.touchedAll);
      await H.selectDocument(board.id);
      window.held = null; window.ended = 0; // held: the solves asked for, while it is a list
      Worker = class extends window.realWorker { postMessage(m, t) { const go = () => super.postMessage(m, t); if (window.held && m?.type === "solve") window.held.push(go); else go(); } terminate() { window.ended++; super.terminate(); } };
    });
    const capacity = thermal.getByRole("button", {name: "Analyse current capacity", exact: true}), over = thermal.locator(".thm-res-body tbody tr").first();
    await thermal.getByRole("tab", {name: /Current capacity/}).click(); await capacity.click(); await status.getByText(/^Checked 5 conductors/).waitFor();
    assert.deepEqual(await over.evaluate(tr => { const verdict = document.createRange(); verdict.selectNodeContents(tr.lastChild); // (the text: with Linux's wider fonts the cell's padding may stick out)
      return [tr.cells[3].textContent, tr.lastChild.textContent, verdict.getBoundingClientRect().right <= tr.closest(".thm-res-body").getBoundingClientRect().right]; }), ["3.00 A all", "Over", true]);
    await over.locator("td").nth(3).hover(); await page.locator(".ui-tooltip").getByText("PDN, all rails together", {exact: true}).waitFor(); await page.mouse.move(0, 0);
    const returnTo = net => page.evaluate(net => { const H = WaffleNavHost, doc = H.doc(), saved = WafflePDN.read(doc); saved.nets[1].returnNet = net; H.edit(() => { WafflePDN.write(doc, saved); }, "PDN setup", H.touchedAll); }, net);
    await returnTo("GNDX"); await capacity.click(); await status.getByText(/^1 return net not solved: GNDX · Checked/).waitFor(); assert.equal(await status.getAttribute("data-tone"), "warning");
    assert.ok((await messages("Current capacity")).includes("Warning: 1 return net not solved: GNDX. J2 has no pin on GNDX. None of its current is counted.")); await returnTo("GND");
    // J2 makes 3V3 from 5V, and J1 has no pin on GND: GND is checked for 3V3 alone, and the words say so.
    await page.evaluate(() => { const H = WaffleNavHost, part = ref => H.doc().items.find(i => i.ref === ref); window.pins = structuredClone([part("J1").pinNets, part("J2").pinNets]);
      H.edit(() => { delete part("J1").pinNets[2]; part("J2").pinNets[3] = "5V"; H.doc().items.push({id: "in", kind: "track", net: "5V", layer: "Top", width: 1, points: [[16, 22], [16, 10]]}); }, "Regulator", H.touchedAll); });
    await capacity.click(); await status.getByText(/^1 return net not checked for all rails together: GND · Checked/).waitFor();
    assert.ok((await messages("Current capacity")).includes("Warning: 1 return net not checked for all rails together: GND. No root source pin carries copper of shared return net GND. Checked for single rails only: 3V3."));
    await page.evaluate(() => { const H = WaffleNavHost; H.edit(() => { const items = H.doc().items; items.pop(); ["J1", "J2"].forEach((ref, k) => { items.find(i => i.ref === ref).pinNets = window.pins[k]; }); }, "Two supplies", H.touchedAll); });

    // An edit during a run is said with its answer; a run that ends when the user is on another board says whose it is; closing the panel ends the run.
    const release = () => page.evaluate(() => { const waiting = window.held; window.held = null; for (const go of waiting) go(); });
    for (const [tool, view, tab, button] of [[pdn, "WafflePDNView", null, "Analyse all rails"], [thermal, "WaffleThermalView", "Temperature rise map", "Analyse temperatures"], [thermal, "WaffleThermalView", /Current capacity/, "Analyse current capacity"]]) {
      const widen = () => page.evaluate(() => { const H = WaffleNavHost; H.edit(() => { H.doc().items.find(i => i.id === "s1").width += .1; }, "Widen", H.touchedAll); });
      const start = async () => { await widen(); /* the check keeps the currents of a board it knows */ await page.evaluate(() => { window.held = []; }); await tool.getByRole("button", {name: button, exact: true}).click(); await page.waitForFunction(() => window.held.length); };
      await page.evaluate(async view => { (await WaffleLazy.need(view)).open(WaffleNavHost); }, view); if (tab) await tool.getByRole("tab", {name: tab}).click();
      const stale = tool.getByText(/^Board changed since the analysis; analyse again/);
      await tool.getByRole("button", {name: button, exact: true}).click(); await page.waitForFunction(() => !WaffleTrace.openSpans().length); assert.equal(await stale.count(), 0, button + ": the board is as it was solved");
      await start(); await widen(); await release(); await stale.waitFor();
      await start(); await page.evaluate(id => { WaffleMessages.set("Thermal", []); WaffleMessages.set("Current capacity", []); return WaffleNavHost.selectDocument(id); }, boards[0]); await release(); await tool.locator(".ui-split-foot-start .ui-status-text").getByText(/^Two rails: /).waitFor();
      if (tab) assert.deepEqual(await page.evaluate(() => [...new Set(WaffleMessages.messages().filter(m => ["Thermal", "Current capacity"].includes(m.group)).map(m => m.document))]), ["Two rails"], button + ": and so do its messages");
      await page.evaluate(() => WaffleNavHost.selectDocument("two-rails"));
      await start(); const ended = await page.evaluate(() => { window.held = null; return window.ended; }); await page.locator("[data-dock-tab=" + await tool.getAttribute("data-tool-surface") + "]").press("Delete"); await tool.waitFor({state: "detached"});
      assert.deepEqual(await page.evaluate(() => [window.ended, WaffleTrace.openSpans()]), [ended + 1, []], button + ": closing the panel ends its run");
    }
    await page.evaluate(() => { Worker = window.realWorker; });

    // 7c. A move in the hand is no part of the design: what reads the board whole puts it back first, and answers for the board as it is recorded.
    await page.setViewportSize({width: 1280, height: 1200}); // the board shows below the floating panels
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleSI", "WaffleDFM", "WaffleTranslatorClient"]);
      window.files = []; WaffleIO.exportFile = async (name, data) => { window.files.push(typeof data === "string" ? data : data.length); return true; };
      const H = WaffleNavHost, v = H.view(); await H.selectDocument("two-rails"); v.restoreCamera({...v.camera(), cx: 40, cy: -25, scale: 8}); H.redraw();
    });
    const at = p => page.evaluate(p => { const H = WaffleNavHost, box = H.canvas().getBoundingClientRect(), s = H.view().worldToScreen(p); return [box.left + s[0], box.top + s[1]]; }, p);
    const place = () => page.evaluate(() => { const H = WaffleNavHost, i = H.doc().items.find(i => i.id === "U1"); return [i.x, i.y, !!H.drag()]; });
    const plain = value => JSON.parse(JSON.stringify(value, (k, v) => /^(ms|phases|stamp|revision|date)$/.test(k) ? undefined : v));
    // reader: [what starts it, what it answers] (Check design is given this board alone: going to another one ends the move by itself.)
    const READERS = {
      "the temperature map": [() => WaffleThermalView.solve(), () => WaffleThermalView.state().map],
      "the capacity check": [() => WaffleThermalView.check(), () => WaffleThermalView.state().check],
      "the PDN analyser": [() => WafflePDNView.analyse(), () => WafflePDNView.state().result],
      "signal integrity": [() => WaffleNavHost.act("si-analysis"), () => WaffleSI.state().result],
      "the DFM check": [() => WaffleNavHost.act("dfm-check"), () => WaffleMessages.messages().filter(m => m.group === "DFM").map(m => m.text.replace(/ in \d+ ms/, ""))],
      "Check design": [() => { const H = WaffleNavHost, alone = Object.assign(Object.create(H.project()), {documents: [H.doc()]}); return WaffleChecks.checkDesign(Object.assign(Object.create(H), {project: () => alone})); }, () => WaffleMessages.messages().filter(m => m.group === "DFM").map(m => m.text.replace(/ in \d+ ms/, ""))],
      "a comparison": [async () => { await WaffleLazy.need(["WaffleGitPicker"]); window.side = await WaffleGit.readSpec({type: "working"}, WaffleNavHost); }, () => window.side.project.documents.find(d => d.id === "two-rails").items.map(i => [i.id, i.x, i.y])],
      "an export": [() => WaffleNavHost.act("export-ipc356"), () => window.files.at(-1).replace(/ on \d{4}-\S+/, "")]
    };
    await page.evaluate(() => { WafflePDNView.open(); const H = WaffleNavHost; H.edit(() => { H.doc().fabPreset = {id: "jlcpcb-2l"}; }, "Fab preset"); });
    for (const [name, [start, answer]] of Object.entries(READERS)) {
      const run = async () => { const files = await page.evaluate(() => window.files.length); await page.evaluate(start); await page.waitForTimeout(400);
        if (name === "an export") await page.waitForFunction(n => window.files.length > n, files); return plain(await page.evaluate(answer)); };
      const recorded = await run(); assert.ok(recorded && (!Array.isArray(recorded) || recorded.length), name + " answers");
      await page.evaluate(() => WaffleNavHost.act("move-object")); await page.mouse.click(...await at([66, 10])); await page.mouse.move(...await at([56, 12]), {steps: 3});
      assert.deepEqual(await place(), [50, 12, true], name + ", control: the part is in the hand");
      const held = await run(); assert.deepEqual(await place(), [60, 10, false], name + " puts the move back");
      assert.deepEqual(held, recorded, name + " is for the recorded board");
      await page.evaluate(() => WaffleNavHost.setTool("select"));
    }

    // 7d. One click in a list of findings marks that row alone, also when its net has more of them.
    const si = page.locator(".si-dialog");
    await page.evaluate(() => { const H = WaffleNavHost, d = H.doc(); H.edit(() => { for (let n = 0; n < 4; n++) d.items.push({id: "sig-" + n, kind: "track", layer: "Top", net: "SIG", width: .2, points: [[10 + 5 * n, 30 + n % 2], [15 + 5 * n, 31 - n % 2]]}); }, "Signal"); return H.act("si-analysis"); });
    await page.waitForFunction(() => WaffleSI.state().result?.events.filter(e => e.net === "SIG").length > 2);
    await si.getByRole("tab", {name: /^Reference/}).click();
    const finding = si.locator(".si-main tbody tr"), found = await finding.count();
    assert.ok(found > 2 && new Set(await finding.locator("td:first-child").allInnerTexts()).size < found, "a net has more than one finding");
    assert.deepEqual((await finding.locator("td").allInnerTexts()).filter(text => /^[a-z]+(?:-[a-z]+)*$/.test(text.trim())), [], "no cell shows a code of the analysis (no-reference)");
    await finding.last().focus(); await page.keyboard.press("Enter");
    assert.deepEqual(await finding.evaluateAll(rows => rows.map((r, i) => r.getAttribute("aria-selected") === "true" ? i : -1).filter(i => i >= 0)), [found - 1], "Enter marks the one row");
    assert.equal(await finding.last().evaluate(row => row === document.activeElement), true, "the keyboard stays in the list");
    await finding.first().click();
    assert.equal(await si.locator(".si-main tbody tr[aria-selected=true]").count(), 1, "a click moves the mark");
    // Another net, analysed on its own: the detail shows it, so no finding of the first stays marked.
    const other = await page.evaluate(() => { const H = WaffleNavHost, t = H.doc().items.find(i => i.kind === "track" && i.net && i.net !== "SIG"); H.select([t.id], t.id); return t.net; });
    await si.getByRole("button", {name: "Analyse selected net"}).click();
    assert.equal(await page.evaluate(() => WaffleSI.state().focus), other, "the detail shows the net of the selection");
    assert.equal(await si.locator(".si-main tbody tr[aria-selected=true]").count(), 0, "no finding of the net before is marked");

    // 8. A dialog uses the same row: its action's run awaits the job, and its footer is as it was afterwards.
    for (const frame of ["plain", "banded"]) {
      await page.evaluate(frame => {
        const status = WaffleUIKit.statusLine("Ready to run");
        WaffleShell.dialog({title: "Long job", frame, body: ["A job."], status, actions: [{label: "Close", role: "dismiss"}, {label: "Run", role: "primary", run: async () => {
          let stop; const done = new Promise((_, no) => { stop = no; });
          WaffleUIKit.jobProgress(status, {done, cancel: () => stop(Error("Cancelled.")), subscribe: fn => fn({done: 1, total: 4})}, () => "Checking");
          await done.catch(() => { status.querySelector(".ui-status-text").textContent = "Stopped."; }); return false;
        }}]});
      }, frame);
      const box = dialog("Long job"), own = box.locator(".ui-split-foot,.work-actions"), at = await footer(own);
      await box.getByRole("button", {name: "Run", exact: true}).focus(); await page.keyboard.press("Enter"); await box.locator(".ui-progress-row").waitFor();
      assert.deepEqual(await footer(own), [at[0], ["Cancel"]], frame + ": the row takes the dialog's footer at its height");
      await box.getByRole("button", {name: "Cancel", exact: true}).click(); await box.getByText("Stopped.", {exact: true}).waitFor();
      assert.deepEqual([await footer(own), await focused()], [at, "Run"], frame + ": the footer and the keyboard are back");
      await box.getByRole("button", {name: "Close", exact: true}).click(); await box.waitFor({state: "detached"});
    }

    assert.deepEqual(errors, [], "no page errors");
    console.log("PASS analysis dialogs: keybinding import skips conflicts, stress filters issues, Simulate resumes extensions, PDN analyses all rails, a long run can be cancelled by keyboard, a rail that is not solved is said, and so is an edit or a change of board during a run, a move in the hand is put back before the board is read");
  } finally { await page.close(); }
};

if (require.main === module)
  require("../support/standalone-chromium.cjs")(() => process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"},
    module.exports, error => { console.error(error); process.exitCode = 1; });
