"use strict";
// Macros walk: flag off, empty catalogue, recording in the status bar (and at capacity), the recorded
// draft in the editor, a step's arguments, invalid argument, missing parameter and alias conflict,
// an unavailable command, replay previewed in the shared review and applied as one Undo step, a
// stopped replay, stepwise cancellation, a stale preview, export and import.
// node tests/automation/browser-butter-macros-ui.cjs [--shots OUTPUT_DIRECTORY]
const assert = require("node:assert/strict");
const path = require("node:path");
const H = require("./butter-intel-ui-shared.cjs");

async function walk(browser, profile, shots) {
  const shot = (page, name, locator = ".panel-macros") => H.shot(page, shots && path.join(shots, profile.name), name, locator);
  const {page, errors} = await H.openDemo(browser, profile, []);
  const panel = page.locator(".panel-macros");
  const widths = ids => page.evaluate(ids => ids.map(id => WaffleNavHost.doc().items.find(i => i.id === id).width), ids);
  try {
    // WaffleIntelUI is already loaded for the graduated Links feature; Macros stays off until its flag.
    assert.equal(await page.evaluate(() => !!document.querySelector(".intel-recording") || !!WaffleKeymap.command("assist.macros")), false);
    await page.evaluate(async () => { WafflePrefs.set("butter.macros", true); await WaffleLazy.need("WaffleButterEditor"); });
    await page.waitForFunction(() => WaffleKeymap.command("assist.macros"));
    await page.evaluate(() => WaffleKeymap.command("assist.macros").run());
    await panel.locator(".ui-empty", {hasText:"No macros yet"}).waitFor();
    await shot(page, "1-empty");

    // Record a width change; the status bar shows the count, then capacity.
    await panel.locator(".pane-heading").getByRole("button", {name:"Record"}).click();
    await page.locator(".intel-recording", {hasText:"Recording · 0 steps"}).waitFor();
    const tracks = await page.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "track" && !i.locked).slice(0, 2).map(i => ({id:i.id, width:i.width})));
    const ids = tracks.map(t => t.id);
    await page.evaluate(id => { WaffleDock.reveal("properties"); WaffleNavHost.select([id], id); }, ids[0]);
    const width = page.locator("#inspector").getByLabel(/^Width \(/).first();
    await width.fill("0.63 mm");
    await width.press("Enter");
    await page.locator(".intel-recording", {hasText:"Recording · 1 step"}).waitFor();
    await shot(page, "2-recording", ".statusbar");
    await page.evaluate(() => WaffleIntelUI.showRecording({status:"recording", count:64, full:true}));
    await shot(page, "3-recording-full", ".statusbar");
    await page.locator(".intel-recording").getByRole("button", {name:"Stop"}).click();
    await panel.locator(".ui-section", {hasText:"New macro"}).waitFor();
    assert.equal(await page.locator(".intel-recording").count(), 0, "the indicator leaves the status bar");
    await shot(page, "4-editor");

    // A step's arguments; an invalid value; a missing parameter.
    await panel.locator(".ui-tree-row").first().click();
    await panel.getByLabel("width", {exact:true}).waitFor();
    await shot(page, "5-step");
    await panel.getByLabel("width", {exact:true}).fill("-1");
    await panel.getByLabel("width", {exact:true}).press("Tab");
    await panel.locator(".ui-prop-error", {hasText:"out of range"}).waitFor();
    await panel.getByRole("button", {name:"Add parameter"}).click();
    await panel.getByLabel("width source").selectOption({label:"Parameter value-1"});
    await panel.getByRole("button", {name:"Remove", exact:true}).first().click();
    await panel.locator(".ui-prop-error", {hasText:"Add parameter value-1"}).waitFor();
    await shot(page, "6-invalid");
    await panel.getByLabel("width source").selectOption({label:"Value"});
    await panel.getByLabel("width", {exact:true}).fill("0.5");
    await panel.getByLabel("Name").fill("Widen tracks");
    await panel.getByLabel("Alias").fill("widen");
    await panel.getByRole("button", {name:"Save macro"}).click();
    await panel.locator(".ui-row", {hasText:"Widen tracks"}).waitFor();

    // A shortcut that another command has is saved, and the notice names that command.
    await page.evaluate(() => WaffleMacrosUI.edit({format:"waffle-macro", version:1, name:"Find thin", alias:"find-thin", parameters:[],
      steps:[{command:"butter.macros.set-track-width", args:{width:0.4}}]}, {draft:true}));
    await panel.getByRole("textbox", {name:"Shortcut"}).fill("Ctrl+F");
    await panel.getByRole("button", {name:"Save macro"}).click();
    await panel.locator('.ui-notice[data-tone=warning]', {hasText:"Saved Find thin. Run it from the / palette as find-thin. Control+F also runs Find"}).waitFor();
    await page.evaluate(async () => { const {result} = await WaffleButter.run("butter.macros.list"); await WaffleButterEditor.apply("butter.macros.remove", {id:result.records.find(m => m.alias === "find-thin").id}); WaffleMacrosUI.render(); });

    // A changed alias keeps the shortcut, which does not clash with the command of the former alias.
    await page.evaluate(async () => {
      const {result} = await WaffleButterEditor.apply("butter.macros.save", {macro:{format:"waffle-macro", version:1, name:"One", alias:"one", shortcut:"Ctrl+Alt+9", steps:[{command:"butter.macros.set-track-width", args:{width:0.4}}]}});
      WaffleMacrosUI.edit(result.macro);
    });
    await panel.getByLabel("Alias").fill("uno");
    await panel.getByRole("button", {name:"Save", exact:true}).click();
    await panel.locator(".ui-notice[data-tone=success]", {hasText:/^Saved One\. Run it from the \/ palette as uno\.$/}).waitFor();
    assert.deepEqual(await page.evaluate(() => ["one", "uno"].map(alias => !!WaffleKeymap.command("butter.macros.alias." + alias))), [false, true]);
    await page.evaluate(async () => { const {result} = await WaffleButter.run("butter.macros.list"); await WaffleButterEditor.apply("butter.macros.remove", {id:result.records.find(m => m.alias === "uno").id}); WaffleMacrosUI.render(); });

    // An alias conflict on a second macro, and a macro whose command is off.
    await page.evaluate(() => WaffleMacrosUI.edit({format:"waffle-macro", version:1, name:"Also widen", alias:"widen", parameters:[],
      steps:[{command:"butter.macros.set-track-width", args:{width:0.4}}]}, {draft:true}));
    await panel.getByRole("button", {name:"Save macro"}).click();
    await panel.locator(".ui-notice", {hasText:"Alias in use"}).waitFor();
    await shot(page, "7-alias-conflict");
    await panel.getByRole("button", {name:"Cancel"}).click();
    // butter.query graduated on by default (#213); turn it off to test the broken-macro state for an unavailable command.
    await page.evaluate(() => WafflePrefs.set("butter.query", false));
    await page.evaluate(() => WaffleButterEditor.apply("butter.macros.save", {macro:{format:"waffle-macro", version:1, name:"Select thin tracks",
      alias:"thin", steps:[{command:"butter.query.search", args:{source:"track where width < 0.2 mm"}, select:true}]}}));
    await page.evaluate(() => WaffleMacrosUI.render());
    await panel.locator(".ui-row[data-state=broken]", {hasText:"Select thin tracks"}).waitFor();
    await shot(page, "8-catalogue");
    await page.evaluate(() => WafflePrefs.set("butter.query", true));

    // Replay: steps and before/after in the shared review, applied as one Undo step.
    await page.evaluate(ids => { const h = WaffleNavHost; h.edit(() => { h.project().units = "mil"; }); h.select(ids, ids[0]); }, ids);
    await panel.locator(".ui-row", {hasText:"Widen tracks"}).hover();
    await panel.locator(".ui-row", {hasText:"Widen tracks"}).getByRole("button", {name:"Run…"}).click();
    let dialog = page.locator("dialog[open].intel-review-dialog");
    await dialog.waitFor();
    // Lengths read in the project's unit, as every dialog that edits them shows them.
    assert.match((await dialog.locator(".ui-diff").first().innerText()).replace(/\s+/g, " "), /^24\.803 mil → 19\.685 mil$/);
    await shot(page, "9-replay", "dialog[open].intel-review-dialog");
    await dialog.getByRole("button", {name:/^Apply/}).click();
    await panel.locator(".ui-notice", {hasText:"2 changes applied as one step"}).waitFor();
    assert.deepEqual(await widths(ids), [0.5, 0.5]);
    await shot(page, "10-applied");
    await panel.locator(".ui-notice").getByRole("button", {name:"Undo"}).click();
    await panel.locator(".ui-notice", {hasText:"Undone"}).waitFor();
    assert.deepEqual(await widths(ids), [0.63, tracks[1].width]);

    // The lengths of other objects do too: a board's grid, a component's height and a pour's settings.
    await page.evaluate(async () => {
      WafflePrefs.set("butter.numericFields", true);
      await WaffleLazy.need(["WaffleButterEditor", "WafflePolygonPour"]);
      const h = WaffleNavHost, doc = h.doc(), part = doc.items.find(i => i.kind === "part");
      const pour = {...WafflePolygonPour.make([[500, 500], [510, 500], [510, 510]], {layer:"Top"}), fillMode:"hatched"};
      h.edit(() => { part.height = 1; doc.items.push(pour); });
      const set = (target, source) => ({command:"butter.numericFields.set", args:{target:{documentId:doc.id, ...target}, source}}), item = (itemId, field) => ({scope:"item", itemId, path:[field]});
      await WaffleButterEditor.apply("butter.macros.save", {macro:{format:"waffle-macro", version:1, name:"Sizes", alias:"sizes", steps:[
        set({scope:"document", path:["grid"]}, "0.508 mm"), set(item(part.id, "height"), "2.54 mm"), set(item(pour.id, "hatchPitch"), "1.27 mm"), set(item(pour.id, "reliefAirGap"), "0 mm")]}});
      WaffleMacrosUI.render();
    });
    await panel.locator(".ui-row", {hasText:"Sizes"}).hover();
    await panel.locator(".ui-row", {hasText:"Sizes"}).getByRole("button", {name:"Run…"}).click();
    await dialog.waitFor();
    const sizes = (await dialog.locator(".ui-diff").allInnerTexts()).map(text => text.replace(/\s+/g, " "));
    assert.deepEqual(sizes.map(text => text.split(" → ")[1]).sort(), ["0 mil", "100 mil", "20 mil", "50 mil"], await dialog.innerText());
    await dialog.getByRole("button", {name:"Cancel"}).click();
    await page.evaluate(async () => {
      const {result} = await WaffleButter.run("butter.macros.list");
      await WaffleButterEditor.apply("butter.macros.remove", {id:result.records.find(m => m.alias === "sizes").id});
      WafflePrefs.set("butter.numericFields", false);
      WaffleMacrosUI.render();
    });

    // Stopped: nothing selected, so the step fails and nothing changes.
    await page.evaluate(() => WaffleNavHost.select([]));
    await panel.locator(".ui-row", {hasText:"Widen tracks"}).hover();
    await panel.locator(".ui-row", {hasText:"Widen tracks"}).getByRole("button", {name:"Run…"}).click();
    dialog = page.locator("dialog[open].intel-review-dialog");
    await dialog.locator(".ui-notice", {hasText:"Stopped"}).waitFor();
    await shot(page, "11-replay-stopped", "dialog[open].intel-review-dialog");
    await dialog.getByRole("button", {name:"Cancel"}).click();

    // A stale preview: the design changes before Apply.
    await page.evaluate(ids => WaffleNavHost.select(ids, ids[0]), ids);
    await panel.locator(".ui-row", {hasText:"Widen tracks"}).hover();
    await panel.locator(".ui-row", {hasText:"Widen tracks"}).getByRole("button", {name:"Run…"}).click();
    dialog = page.locator("dialog[open].intel-review-dialog");
    await dialog.waitFor();
    await page.evaluate(id => { const h = WaffleNavHost; h.edit(() => { h.doc().items.find(i => i.id === id).width = 0.7; }, "Nudge"); }, ids[1]);
    await dialog.getByRole("button", {name:/^Apply/}).click();
    await dialog.locator(".ui-notice", {hasText:"Out of date"}).waitFor();
    await shot(page, "12-stale", "dialog[open].intel-review-dialog");
    await dialog.getByRole("button", {name:"Cancel"}).click();

    // Step by step, cancelled at the first step.
    await panel.locator(".ui-row", {hasText:"Widen tracks"}).hover();
    await panel.getByRole("button", {name:"More actions for Widen tracks"}).click();
    await page.getByRole("menuitem", {name:"Step through…"}).click();
    dialog = page.locator("dialog[open].intel-review-dialog");
    await dialog.waitFor();
    await dialog.getByRole("button", {name:"Cancel"}).click();
    await panel.locator(".ui-notice", {hasText:"Stopped at step 1"}).waitFor();
    await shot(page, "13-stepwise-stopped");

    // A follow-up edit can land between the synchronous apply and the review dialog closing.
    await page.evaluate(ids => WaffleNavHost.select(ids, ids[0]), ids);
    await panel.locator(".ui-row", {hasText:"Widen tracks"}).hover();
    await panel.locator(".ui-row", {hasText:"Widen tracks"}).getByRole("button", {name:"Run…"}).click();
    await dialog.waitFor();
    await page.evaluate(() => {
      const h = WaffleNavHost, doc = h.doc();
      const off = h.on("change", () => {
        off();
        queueMicrotask(() => h.edit(() => { doc.name = "Later edit"; }, "Rename", [{doc, items:[], fields:["name"]}]));
      });
    });
    await dialog.getByRole("button", {name:/^Apply/}).click();
    await panel.locator(".ui-notice", {hasText:"Other edits followed: step back with Edit › Undo."}).waitFor();
    assert.equal(await panel.locator(".ui-notice").getByRole("button").count(), 0, "a receipt has no Undo once another edit followed");
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().name), "Later edit");
    assert.deepEqual(await widths(ids), [0.5, 0.5]);

    // Export shows the package and its permissions.
    await panel.locator(".ui-row", {hasText:"Widen tracks"}).hover();
    await panel.getByRole("button", {name:"More actions for Widen tracks"}).click();
    await page.getByRole("menuitem", {name:"Export…"}).click();
    dialog = page.locator("dialog[open]");
    await dialog.getByText("widen.waffle-extension").waitFor();
    await shot(page, "14-export", "dialog[open]");
    await dialog.getByRole("button", {name:"Cancel"}).click();

    // Import opens a portable record in the editor before anything is saved.
    await panel.getByRole("button", {name:"Import…"}).first().click();
    dialog = page.locator("dialog[open]");
    await dialog.getByLabel("Macro record").fill(JSON.stringify({format:"waffle-macro", version:1, name:"Shared widen", alias:"shared-widen",
      steps:[{command:"butter.macros.set-track-width", args:{width:{$parameter:"width"}}}], parameters:[{name:"width", type:"number", default:0.3}]}));
    await dialog.getByRole("button", {name:"Open in editor"}).click();
    await panel.locator(".ui-badge", {hasText:"Imported"}).waitFor();
    await shot(page, "15-imported");

    await page.evaluate(() => WafflePrefs.set("butter.macros", false));
    await page.waitForFunction(() => !document.querySelector(".panel-macros") && !WaffleKeymap.command("assist.macros"));
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}

H.runWalk(walk, "SKIP Macros panel walk: Playwright Core unavailable.", "PASS Macros panel: off, empty, recording and capacity, draft editor, invalid argument, missing parameter, alias conflict, unavailable command, reviewed replay with one Undo, stopped, stale, stepwise cancel, export, import.");
