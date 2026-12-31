"use strict";
// Browser E2E test for per-rule-type Online & Batch DRC Check Selection in the Rules Editor:
// - Check Selection grouped matrix (categories + Built-in Checks, Batch-only disabled cells, non-DRC omitted)
// - Inline Online/Batch checkboxes in typeView(type) and contextual notice in ruleView(r)
// - Toggling Width Online off while keeping Batch on clears online DRC markers while manual DRC still reports
// - Single Undo restores online DRC markers and removes doc.ruleCheckSelection
// - Enable all deletes doc.ruleCheckSelection cleanly
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

async function run(browser) {
  const page = await browser.newPage({viewport: {width: 1440, height: 960}, reducedMotion: "reduce"});
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(15000);
  try {
    await page.goto(pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => !!globalThis.WaffleNavHost?.replaceProject);

    // Load a deterministic PCB with one Width violation (0.10 < 0.15 mm) and one Clearance violation (0.10 < 0.20 mm).
    await page.evaluate(async () => {
      const h = WaffleNavHost;
      const p = Waffle.project("Check selection E2E", []);
      const board = {
        ...Waffle.sheet("pcb", "Test Board"),
        id: "board-1",
        outline: [[-2, -2], [12, -2], [12, 12], [-2, 12]],
        items: [
          {id: "t-narrow", kind: "track", layer: "Top", net: "A", width: 0.10, points: [[0, 0], [8, 0]]},
          {id: "t-near", kind: "track", layer: "Top", net: "B", width: 0.20, points: [[0, 0.25], [8, 0.25]]}
        ]
      };
      p.documents = [board];
      await h.replaceProject(p, {force: true, dirty: false});
      await WaffleLazy.need("WaffleDRCView");
      WaffleDRCView.setEnabled(true);
    });

    // Wait for online DRC to report both clearance and width markers.
    await page.waitForFunction(() => {
      const types = new Set((WaffleDRCView.violations("board-1") || []).map(v => v.type));
      return types.has("width") && types.has("clearance");
    });

    // Open Rules and Constraints Editor.
    const openRules = async (section) => {
      await page.evaluate(async sec => {
        if (sec) {
          await WaffleLazy.need("WaffleRulesEditor");
          const h = WaffleNavHost;
          WaffleRulesEditor.open({project: h.project(), doc: h.doc(), defs: h.defs(), edit: h.edit, info: h.info, units: h.units?.(), section: sec});
        } else {
          await WaffleNavHost.act("rules");
        }
      }, section);
      const dlg = page.locator("dialog[open].rules-editor");
      await dlg.waitFor();
      return dlg;
    };

    const dialog = await openRules();

    // 1. Check Selection tree node exists with no exclusion count badge initially.
    const checksNode = dialog.locator('[data-key="checks:"]');
    await checksNode.waitFor();
    assert.equal(await checksNode.locator(".ui-row-meta .ui-count").count(), 0, "no exclusion count badge when all enabled");

    // Open Check Selection matrix view.
    await checksNode.click();
    await dialog.getByRole("heading", {name: "Check selection"}).waitFor();

    // Verify batch-only checks show disabled Online checkbox, and Built-in Checks are present.
    const unroutedOnline = dialog.getByRole("checkbox", {name: "Un-Routed Net Online DRC (batch only)"});
    assert.equal(await unroutedOnline.isDisabled(), true);
    assert.equal(await dialog.getByRole("checkbox", {name: "Room Definition Online DRC (batch only)"}).isDisabled(), true);
    assert.equal(await dialog.getByRole("checkbox", {name: "Routing Topology Online DRC (batch only)"}).isDisabled(), true);
    assert.equal(await dialog.getByRole("checkbox", {name: "Net Antennae Online DRC"}).isEnabled(), true);
    assert.equal(await dialog.getByRole("checkbox", {name: "Missing Courtyard Batch DRC"}).isEnabled(), true);

    // Non-DRC types must not appear in Check Selection table.
    const tableText = await dialog.locator(".rules-checks-table").innerText();
    for (const nonDrc of ["Solder Mask Expansion", "Paste Mask Expansion", "Fanout Control", "Supply Nets", "Routing Priority", "Routing Corners"]) {
      assert.ok(!tableText.includes(nonDrc), nonDrc + " must not appear in Check Selection table");
    }

    // 2. Non-DRC typeView omits Online/Batch checkboxes; DRC typeView includes them.
    await dialog.locator('[data-key="type:solderMask"]').click();
    assert.equal(await dialog.locator(".rules-check-modes").count(), 0, "non-DRC typeView omits Online/Batch checkboxes");

    await dialog.locator('[data-key="type:unrouted"]').click();
    assert.equal(await dialog.getByRole("checkbox", {name: "Un-Routed Net Online DRC (batch only)"}).isDisabled(), true);
    assert.equal(await dialog.getByRole("checkbox", {name: "Un-Routed Net Batch DRC"}).isChecked(), true);

    // 3. Toggle Width Online DRC OFF via Width typeView while keeping Batch DRC ON.
    await dialog.locator('[data-key="type:width"]').click();
    const widthOnline = dialog.getByRole("checkbox", {name: "Width Online DRC"});
    const widthBatch = dialog.getByRole("checkbox", {name: "Width Batch DRC"});
    assert.equal(await widthOnline.isChecked(), true);
    assert.equal(await widthBatch.isChecked(), true);
    await widthOnline.uncheck();
    assert.equal(await checksNode.locator(".ui-row-meta .ui-count").textContent(), "1", "tree badge reflects 1 excluded check");

    // 4. Open individual Width rule: verify contextual .ui-notice and Check Selection jump button.
    const widthRuleId = await page.evaluate(() => WaffleRules.effective(WaffleNavHost.doc(), WaffleNavHost.project()).list.find(r => r.type === "width").id);
    await dialog.locator('[data-key="rule:' + widthRuleId + '"]').click();
    const notice = dialog.locator(".rules-check-notice");
    await notice.waitFor();
    assert.match(await notice.innerText(), /Online DRC is off for Width on this board/);
    await notice.getByRole("button", {name: "Check selection"}).click();
    await dialog.getByRole("heading", {name: "Check selection"}).waitFor();
    assert.equal(await dialog.getByRole("checkbox", {name: "Width Online DRC"}).isChecked(), false);
    assert.equal(await dialog.getByRole("checkbox", {name: "Width Batch DRC"}).isChecked(), true);

    // 5. Commit with OK: online DRC markers clear Width (Clearance remains); manual Batch DRC still reports Width.
    const historyBefore = await page.evaluate(() => WaffleNavHost.undoSteps().history.length);
    await dialog.getByRole("button", {name: "Save", exact: true}).click();
    await dialog.waitFor({state: "hidden"});

    const afterCommit = await page.evaluate(() => ({
      sel: WaffleNavHost.doc().ruleCheckSelection,
      history: WaffleNavHost.undoSteps().history.length
    }));
    assert.deepEqual(afterCommit.sel, {batch: [], online: ["width"]});
    assert.equal(afterCommit.history, historyBefore + 1, "committed in one undo step");

    // Wait for online DRC to rebuild and clear Width while keeping Clearance.
    await page.waitForFunction(() => {
      const types = new Set((WaffleDRCView.violations("board-1") || []).map(v => v.type));
      return !types.has("width") && types.has("clearance");
    });

    // Run manual batch DRC and verify Width is STILL reported in batch results.
    const batchTypes = await page.evaluate(async () => {
      const res = await WaffleDRCView.run();
      return [...new Set((res?.violations || []).map(v => v.type))].sort();
    });
    assert.deepEqual(batchTypes, ["clearance", "netAntennae", "width"], "manual batch DRC still reports Width");

    // 6. Single Undo restores doc.ruleCheckSelection = undefined AND restores online Width marker.
    await page.evaluate(() => WaffleNavHost.act("undo"));
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().ruleCheckSelection), undefined);
    await page.waitForFunction(() => {
      const types = new Set((WaffleDRCView.violations("board-1") || []).map(v => v.type));
      return types.has("width") && types.has("clearance");
    });

    // 7. Reopen directly to section:"checks", disable Clearance Batch + Width Online, Apply, then Enable all deletes ruleCheckSelection.
    const dlg2 = await openRules("checks");
    await dlg2.getByRole("heading", {name: "Check selection"}).waitFor();
    await dlg2.getByRole("checkbox", {name: "Width Online DRC", exact: true}).uncheck();
    await dlg2.getByRole("checkbox", {name: "Clearance Batch DRC", exact: true}).uncheck();
    await dlg2.getByRole("button", {name: "Apply", exact: true}).click();
    assert.deepEqual(await page.evaluate(() => WaffleNavHost.doc().ruleCheckSelection), {batch: ["clearance"], online: ["width"]});

    await dlg2.getByRole("button", {name: "Enable all", exact: true}).click();
    assert.equal(await dlg2.locator('[data-key="checks:"] .ui-row-meta .ui-count').count(), 0);
    await dlg2.getByRole("button", {name: "Save", exact: true}).click();
    await dlg2.waitFor({state: "hidden"});
    assert.equal(await page.evaluate(() => "ruleCheckSelection" in WaffleNavHost.doc()), false,
      "Enable all deletes doc.ruleCheckSelection");

    // A parallel change to check selection must not be overwritten by the open editor's copy.
    const stale = await openRules("checks");
    await stale.getByRole("checkbox", {name:"Width Online DRC", exact:true}).uncheck();
    await page.evaluate(() => {
      const h = WaffleNavHost;
      h.edit(() => {h.doc().ruleCheckSelection = {batch:["clearance"],online:[]};});
    });
    await stale.getByRole("button", {name:"Save", exact:true}).click();
    await stale.getByText(/Reopen the Rules editor/).waitFor();
    assert.deepEqual(await page.evaluate(() => WaffleNavHost.doc().ruleCheckSelection), {batch:["clearance"], online:[]});
    await stale.evaluate(d => d.close());
    await page.evaluate(() => WaffleNavHost.act("undo"));

    // Refusing an edit must keep the draft open and retryable. A switch just after the edit
    // returns must not dispatch the DRC command to the newly active board.
    await page.evaluate(() => {
      const h = WaffleNavHost;
      let current = true, attempts = 0;
      WaffleRulesEditor.open({...WaffleProjectSession.command(h), section:"checks", isCurrent:() => current,
        edit(...args) {
          if (!attempts++) return false;
          const ok = h.edit(...args);
          current = false;
          return ok;
        }});
    });
    const draft = page.locator("dialog[open].rules-editor");
    await draft.getByRole("checkbox", {name:"Width Online DRC", exact:true}).uncheck();
    await draft.getByRole("button", {name:"Save", exact:true}).click();
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().ruleCheckSelection), undefined);
    await draft.getByRole("button", {name:"Save and run DRC"}).click();
    assert.deepEqual(await page.evaluate(() => WaffleNavHost.doc().ruleCheckSelection), {batch:[], online:["width"]});
    assert.equal(await draft.count(), 1, "the superseded command stopped before closing and running DRC");
    await draft.evaluate(d => d.close());

    // An import leaves out what only Waffle's default rule of a kind governs. The editor says so and why. A new rule for all
    // turns the check on, with no change of the selection; with one for some objects it is on in part.
    await page.evaluate(() => {
      const h = WaffleNavHost;
      h.edit(() => {h.doc().ruleCheckSelection = {batch:["widthDefaults"], online:["widthDefaults"]};});
    });
    const imported = await openRules("checks"), widthOf = mode => imported.getByRole("checkbox", {name:"Width " + mode + " DRC", exact:true});
    assert.deepEqual([await widthOf("Online").isChecked(), await widthOf("Batch").isChecked()], [false, false]);
    await imported.getByText(/only Waffle's default rule applies/).waitFor();
    await imported.getByRole("button", {name:"Width", exact:true}).click();
    await imported.getByText(/only Waffle's default rule applies/).waitFor();
    await imported.getByRole("button", {name:"New rule", exact:true}).click();
    assert.equal(await imported.locator(".rules-check-notice").count(), 0, "the new rule is checked");
    await imported.getByRole("button", {name:"Save", exact:true}).click();
    await imported.waitFor({state:"hidden"});
    assert.deepEqual(await page.evaluate(() => WaffleNavHost.doc().ruleCheckSelection), {batch:["widthDefaults"], online:["widthDefaults"]});
    await page.waitForFunction(() => (WaffleDRCView.violations("board-1") || []).some(v => v.type === "width"));
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await page.waitForFunction(() => {
      const list = WaffleDRCView.violations("board-1") || [];
      return list.some(v => v.type === "clearance") && !list.some(v => v.type === "width");
    });
    await page.evaluate(() => WaffleNavHost.edit(() => {
      const p = WaffleNavHost.project(), d = WaffleNavHost.doc(), set = WaffleRules.migrate(WaffleRules.stored(d, p));
      WaffleRules.placeRule(set.list, WaffleRules.make("width", "Some", {min:.2, scope:WaffleDesignQueryRecord.selector("net", "Nowhere")}), 1);
      WaffleRules.store(d, p, set);
    }));
    const part = await openRules("checks"), box = part.getByRole("checkbox", {name:"Width Batch DRC", exact:true});
    assert.deepEqual(await box.evaluate(b => [b.indeterminate, b.checked]), [true, false]);
    await box.click();
    assert.deepEqual(await box.evaluate(b => [b.indeterminate, b.checked]), [false, true], "one click turns the whole check on");
    await part.evaluate(d => d.close());

    // Every type of rule has the same page: one value column, a unit inside its field and not in the caption, a wide
    // table that scrolls in its own frame, and a footer that says nothing of the page before.
    await page.evaluate(() => WaffleNavHost.edit(() => {
      const p = WaffleNavHost.project(), d = WaffleNavHost.doc(), set = WaffleRules.migrate(WaffleRules.stored(d, p));
      for (const type of Object.keys(WaffleRules.types)) WaffleRules.placeRule(set.list, WaffleRules.make(type, "Every " + type), 1);
      WaffleRules.store(d, p, set);
    }));
    const every = await openRules();
    const faults = await every.evaluate(d => {
      const out = [], pane = d.querySelector(".rules-pane"), foot = () => d.querySelector(".rules-footer .ui-status-text").textContent, columns = new Set();
      const count = foot(), nodes = [...d.querySelectorAll('[data-key^="rule:"]')].map(n => n.dataset.key);
      if (nodes.length < Object.keys(WaffleRules.types).length) out.push("only " + nodes.length + " rules");
      for (const key of nodes) {
        [...d.querySelectorAll(".rules-node")].find(n => n.dataset.key === key).click();
        const name = pane.querySelector("h3").textContent, say = text => out.push(name + ": " + text);
        if (foot() !== count) say("the footer still says " + foot());
        const single = [...pane.querySelectorAll("button")].find(b => b.textContent === "Single value for all");
        if (single) { single.nextElementSibling.click(); [...pane.querySelectorAll(".ui-matrix input")].at(0).value = "0.3"; pane.querySelector(".ui-matrix input").dispatchEvent(new Event("change")); single.click(); if (foot() === count) say("nothing says that the cells are kept"); single.nextElementSibling.click(); }
        if (pane.scrollWidth > pane.clientWidth) say("the page scrolls sideways");
        for (const row of pane.querySelectorAll(".ui-prop-row")) {
          columns.add(Math.round(row.children[1].getBoundingClientRect().x));
          if (/\((?:ps|V|A|%|°|°C|µm|×|mm|mil)\W?/.test(row.firstElementChild.textContent)) say("a unit in the caption " + row.firstElementChild.textContent);
        }
        for (const input of pane.querySelectorAll('input[aria-label$=")"]:not(.ui-matrix input,[type=checkbox])')) if (!input.parentElement.querySelector(".ui-field-unit")) say("no unit in " + input.getAttribute("aria-label"));
      }
      if (columns.size !== 1) out.push("values start at " + [...columns]);
      return out;
    });
    assert.deepEqual(faults, [], "the page of every rule type");
    await every.evaluate(d => { WaffleDocViews.close("rules"); if (d.open) d.close(); });
    assert.deepEqual(errors, [], "no uncaught page errors");
    console.log("PASS browser-rule-check-selection: Check Selection UI, inline type toggles, rule notice, online vs batch DRC, Undo, Enable all");
  } finally {
    await page.close();
  }
}

module.exports = run;
if (require.main === module) {
  (async () => {
    const browser = await require("../support/playwright.cjs").chromium.launch({
      ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"}),
      args: ["--allow-file-access-from-files"]
    });
    try { await run(browser); } finally { await browser.close(); }
  })().catch(e => { console.error(e); process.exitCode = 1; });
}
