"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

const appUrl = pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href;

async function openDemoBoard(page) {
  await page.goto(appUrl);
  await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
  await page.waitForFunction(() => globalThis.WaffleNavHost?.project()?.name === "Sensor interface" &&
    !document.querySelector("dialog.sp-dialog[open]"));
  await page.evaluate(() => {
    const pcb = WaffleNavHost.project().documents.find(d => d.kind === "pcb");
    WaffleNavHost.selectDocument(pcb.id);
  });
  await page.waitForFunction(() => WaffleNavHost.doc()?.kind === "pcb");
}

async function openRulesDialog(page) {
  await page.evaluate(() => WaffleNavHost.act("rules"));
  const dialog = page.locator("dialog[open]").filter({has: page.locator(".rules-node")});
  await dialog.waitFor();
  return dialog;
}

module.exports = async function run(browser) {
  const page = await browser.newPage({viewport: {width: 1360, height: 900}});
  const errors = [];
  page.setDefaultTimeout(12000);
  page.on("pageerror", e => errors.push(e.message));
  try {
    await openDemoBoard(page);

    // 1. Autocomplete popup in Rules custom query field (native + classic syntax, keyboard & mouse).
    let dialog = await openRulesDialog(page);
    const widthId = await page.evaluate(() =>
      WaffleRules.effective(WaffleNavHost.doc(), WaffleNavHost.project()).list.find(r => r.type === "width").id
    );
    await dialog.locator(`[data-key="rule:${widthId}"]`).click();
    await dialog.getByRole("combobox", {name: "Where the object matches: object kind"}).selectOption("query");

    // Preserve textbox ARIA role (required by browser-query-filter.js).
    const scopeInput = dialog.getByRole("textbox", {name: "Scope query"});
    await scopeInput.waitFor();
    const popup = dialog.locator(".ui-select-list[data-completion][role='listbox']").first();

    // Native syntax + Tab / Enter / ArrowDown / ArrowUp / Escape (closes ONLY popup, NOT Rules dialog!).
    await scopeInput.fill("");
    await scopeInput.focus();
    await scopeInput.pressSequentially("tr");
    await popup.waitFor({state: "visible"});
    assert.equal(await popup.locator(".ui-select-option[aria-selected='true'] .query-complete-label").textContent(), "track");
    await scopeInput.press("Tab");
    assert.equal(await scopeInput.inputValue(), "track ");

    await scopeInput.pressSequentially("wh");
    await popup.waitFor({state: "visible"});
    assert.equal(await popup.locator(".ui-select-option[aria-selected='true'] .query-complete-label").textContent(), "where");
    await scopeInput.press("Enter");
    assert.equal(await scopeInput.inputValue(), "track where ");

    // Field suggestions appear right after "where ", keyboard ArrowDown/ArrowUp moves selection.
    await popup.waitFor({state: "visible"});
    const firstLabel = await popup.locator(".ui-select-option").nth(0).locator(".query-complete-label").textContent();
    const secondLabel = await popup.locator(".ui-select-option").nth(1).locator(".query-complete-label").textContent();
    assert.notEqual(firstLabel, secondLabel);
    await scopeInput.press("ArrowDown");
    assert.equal(await popup.locator(".ui-select-option[aria-selected='true'] .query-complete-label").textContent(), secondLabel);
    await scopeInput.press("ArrowUp");
    assert.equal(await popup.locator(".ui-select-option[aria-selected='true'] .query-complete-label").textContent(), firstLabel);

    // Escape dismisses ONLY the completion popup and leaves Rules dialog open!
    await scopeInput.press("Escape");
    await popup.waitFor({state: "hidden"});
    assert.equal(await dialog.isVisible(), true, "Escape on completion popup must not close Rules dialog");

    // Classic Altium syntax + mouse click + chained entity completion.
    await scopeInput.fill("");
    await scopeInput.pressSequentially("InNe");
    await popup.waitFor({state: "visible"});
    await popup.locator(".ui-select-option", {has: page.locator(".query-complete-label", {hasText: /^InNet$/})}).click();
    assert.equal(await scopeInput.inputValue(), "InNet('");
    // Chained net completions pop up immediately.
    await popup.waitFor({state: "visible"});
    await popup.locator(".ui-select-option", {has: page.locator(".query-complete-label", {hasText: /^GND$/})}).click();
    assert.equal(await scopeInput.inputValue(), "InNet('GND')");
    await popup.waitFor({state: "hidden"});

    // 2. Live rule scope preview: > 0 matches, clickable cross-probe, no aria-invalid flash, 0 matches, real error.
    const preview = dialog.locator(".rules-query-preview").first();
    const countBadge = preview.locator(".rules-query-count");
    await page.waitForFunction(() => {
      const b = document.querySelector("dialog[open] .rules-query-count");
      return b && !b.hidden && /^[1-9]\d* match/.test(b.textContent);
    });
    const samples = preview.locator(".rules-query-sample");
    assert.ok((await samples.count()) > 0, "live preview renders clickable matched sample objects");
    assert.ok((await preview.locator(".rules-query-samples").getByRole("button").count()) > 0, "sample rows expose native button ARIA role");

    // Clicking a sample object cross-probes/selects/highlights on the board canvas without closing Rules.
    await page.evaluate(() => { WaffleNavHost.select([]); WaffleNavHost.setHighlight(""); });
    await samples.first().click();
    await page.waitForFunction(() => WaffleNavHost.selection().length > 0 || !!WaffleNavHost.highlight());
    assert.equal(await dialog.isVisible(), true, "cross-probing a sample keeps Rules dialog open");

    // Verify NO aria-invalid flash during valid typing.
    await page.evaluate(() => {
      const el = document.querySelector("dialog[open] .rules-query-input");
      window.__invalidFlashes = 0;
      window.__invalidObserver = new MutationObserver(() => {
        if (el.getAttribute("aria-invalid") === "true") window.__invalidFlashes++;
      });
      window.__invalidObserver.observe(el, {attributes: true, attributeFilter: ["aria-invalid"]});
    });
    await scopeInput.fill("track");
    await scopeInput.fill("track where width < 1 mm");
    await page.waitForFunction(() =>
      document.querySelector("dialog[open] .rules-query")?.textContent === "track where width < 1 mm" &&
      /^[1-9]\d* match/.test(document.querySelector("dialog[open] .rules-query-count")?.textContent || "")
    );
    const flashes = await page.evaluate(() => {
      window.__invalidObserver.disconnect();
      return window.__invalidFlashes;
    });
    assert.equal(flashes, 0, "valid typing must never flash aria-invalid");

    // 0 matches preview with warning tone and no aria-invalid.
    await scopeInput.fill("InNet('NO_SUCH_NET_XYZ')");
    await page.waitForFunction(() => {
      const b = document.querySelector("dialog[open] .rules-query-count");
      return b && !b.hidden && b.textContent === "0 matches" && b.dataset.tone === "warning";
    });
    assert.equal(await scopeInput.getAttribute("aria-invalid"), null);
    assert.equal(await samples.count(), 0);

    // 4a. WaffleQueryFieldUI hints: inferred-unit and case-alternative inside Rules.
    await scopeInput.fill("track where width < 0.2");
    await dialog.locator(".query-field-ghost").waitFor({state: "visible"});
    assert.match(await dialog.locator(".query-field-ghost").textContent(), /Width uses mm/);

    await scopeInput.fill('part where designator = "u1"');
    const useU1 = dialog.getByRole("button", {name: "Use U1", exact: true});
    await useU1.waitFor({state: "visible"});
    await useU1.click();
    assert.equal(await scopeInput.inputValue(), 'part where designator = "U1"');
    await page.waitForFunction(() => document.querySelector("dialog[open] .rules-query-count")?.textContent === "1 match");

    // P1-2 regression: typing or accepting a valid query and immediately navigating to Check Selection
    // (< 50 ms, before 160 ms debounce) and returning to the rule must preserve the edited query.
    await scopeInput.fill("track where width < 0.8 mm");
    await dialog.locator('[data-key="checks:"]').click();
    await dialog.getByRole("heading", {name: "Check selection"}).waitFor();
    await dialog.locator(`[data-key="rule:${widthId}"]`).click();
    await scopeInput.waitFor();
    assert.equal(await scopeInput.inputValue(), "track where width < 0.8 mm", "typed valid query survives immediate Check Selection navigation");

    await scopeInput.fill("");
    await scopeInput.pressSequentially("InNet('GN");
    await popup.waitFor({state: "visible"});
    await scopeInput.press("Enter");
    assert.equal(await scopeInput.inputValue(), "InNet('GND')");
    await dialog.locator('[data-key="checks:"]').click();
    await dialog.getByRole("heading", {name: "Check selection"}).waitFor();
    await dialog.locator(`[data-key="rule:${widthId}"]`).click();
    await scopeInput.waitFor();
    assert.equal(await scopeInput.inputValue(), 'object where in net "GND"', "accepted query survives immediate Check Selection navigation");

    // Real syntax error sets aria-invalid="true" and blocks Apply (even if clicked before debounce finishes).
    await scopeInput.fill("track where ???");
    await dialog.getByRole("button", {name: "Apply", exact: true}).click();
    await page.waitForFunction(() => {
      const el = document.querySelector("dialog[open] .rules-query-input");
      const st = document.querySelector("dialog[open] .rules-query-status");
      const fb = document.querySelector("dialog[open] .rules-footer .ui-status-line[data-tone=danger]");
      return el?.getAttribute("aria-invalid") === "true" && st?.dataset.tone === "danger" && st.textContent.trim().length > 0 && fb?.textContent.trim().length > 0;
    });
    assert.equal(await preview.isVisible(), false, "preview hides on invalid syntax");

    // 3. Dual-scope Clearance rule: independent completion & live previews on both fields.
    const clearanceId = await page.evaluate(() =>
      WaffleRules.effective(WaffleNavHost.doc(), WaffleNavHost.project()).list.find(r => r.type === "clearance").id
    );
    await dialog.locator(`[data-key="rule:${clearanceId}"]`).click();
    await dialog.getByRole("combobox", {name: "Where the first object matches: object kind"}).selectOption("query");
    await dialog.getByRole("combobox", {name: "Where the second object matches: object kind"}).selectOption("query");
    const firstScope = dialog.locator("fieldset.rules-scope").nth(0);
    const secondScope = dialog.locator("fieldset.rules-scope").nth(1);
    const input1 = firstScope.getByRole("textbox", {name: "Scope query"});
    const input2 = secondScope.getByRole("textbox", {name: "Scope query"});
    assert.notEqual(await input1.getAttribute("aria-controls"), await input2.getAttribute("aria-controls"), "dual scopes have unique listbox IDs");

    await input1.fill("InNet('GND')");
    await input2.fill("IsComponent");
    await page.waitForFunction(() => {
      const badges = [...document.querySelectorAll("dialog[open] fieldset.rules-scope .rules-query-count")];
      return badges.length === 2 && badges.every(b => !b.hidden && /^[1-9]\d* match/.test(b.textContent));
    });
    const c1 = await firstScope.locator(".rules-query-count").textContent();
    const c2 = await secondScope.locator(".rules-query-count").textContent();
    assert.notEqual(c1, c2, "dual scopes show independent match counts");

    // Opening completion on Scope 2 leaves Scope 1's completion hidden.
    await input2.fill("");
    await input2.pressSequentially("OnLa");
    await secondScope.locator(".ui-select-list[data-completion]").waitFor({state: "visible"});
    assert.equal(await firstScope.locator(".ui-select-list[data-completion]").isVisible(), false);
    await input2.press("Escape");
    await secondScope.locator(".ui-select-list[data-completion]").waitFor({state: "hidden"});
    assert.equal(await dialog.isVisible(), true);

    await page.evaluate(() => WaffleDocViews.close("rules")); // the tab's ×, without saving

    // 4b. Uncommitted working net class autocomplete, validation & live preview (imported into working before Apply).
    await page.evaluate(() => {
      const h = WaffleNavHost, doc = h.doc(), project = h.project();
      const base = WaffleRules.effective(doc, project);
      const draft = JSON.parse(JSON.stringify(base));
      draft.netClasses = {...(draft.netClasses || {}), DraftPowerRail: ["GND"]};
      const fakeFile = {name: "draft.waffle-rules", text: async () => JSON.stringify(draft)};
      WaffleRulesEditor.open({
        project, doc, defs: h.defs(),
        revision: () => h.revision(),
        edit: (fn, label) => h.edit(fn, label),
        info: m => h.info(m),
        importRulesFile: fakeFile
      });
    });
    dialog = page.locator("dialog[open]").filter({has: page.locator(".rules-node")});
    await dialog.waitFor();
    await page.waitForFunction(() => /Imported draft\.waffle-rules/i.test(document.querySelector("dialog[open] .rules-footer .ui-status-text")?.textContent || ""));
    await dialog.locator(`[data-key="rule:${widthId}"]`).click();
    await dialog.getByRole("combobox", {name: "Where the object matches: object kind"}).selectOption("query");
    const workingInput = dialog.getByRole("textbox", {name: "Scope query"});
    const workingPopup = dialog.locator(".ui-select-list[data-completion]").first();
    await workingInput.fill("");
    await workingInput.pressSequentially("InNetClass('Draft");
    await workingPopup.waitFor({state: "visible"});
    assert.equal(await workingPopup.locator(".ui-select-option[aria-selected='true'] .query-complete-label").textContent(), "DraftPowerRail");
    await workingInput.press("Enter");
    assert.equal(await workingInput.inputValue(), "InNetClass('DraftPowerRail')");
    await page.waitForFunction(() => {
      const b = document.querySelector("dialog[open] .rules-query-count");
      return b && !b.hidden && /^[1-9]\d* match/.test(b.textContent);
    });
    // Confirm DraftPowerRail is still uncommitted in project!
    assert.equal(await page.evaluate(() => !!WaffleRules.stored(WaffleNavHost.doc(), WaffleNavHost.project()).netClasses?.DraftPowerRail), false);
    await page.evaluate(() => WaffleDocViews.close("rules")); // the tab's ×, without saving

    // 5. Works cleanly with butter.query === false (no Inspect in Query button, full autocomplete + preview + cross-probe).
    await page.evaluate(() => WafflePrefs.set("butter.query", false));
    dialog = await openRulesDialog(page);
    await dialog.locator(`[data-key="rule:${widthId}"]`).click();
    await dialog.getByRole("combobox", {name: "Where the object matches: object kind"}).selectOption("query");
    const offInput = dialog.getByRole("textbox", {name: "Scope query"});
    const offPopup = dialog.locator(".ui-select-list[data-completion]").first();
    await offInput.fill("");
    await offInput.pressSequentially("IsTr");
    await offPopup.waitFor({state: "visible"});
    await offInput.press("Enter");
    assert.equal(await offInput.inputValue(), "IsTrack ");
    await page.waitForFunction(() => {
      const b = document.querySelector("dialog[open] .rules-query-count");
      return b && !b.hidden && /^[1-9]\d* match/.test(b.textContent);
    });
    assert.equal(await dialog.locator(".rules-query-inspect:visible").count(), 0, "Inspect in Query button is hidden when butter.query is false");
    await page.evaluate(() => { WaffleNavHost.select([]); WaffleNavHost.setHighlight(""); });
    await dialog.locator(".rules-query-sample").first().click();
    await page.waitForFunction(() => WaffleNavHost.selection().length > 0 || !!WaffleNavHost.highlight());
    await page.evaluate(() => WaffleDocViews.close("rules")); // the tab's ×, without saving

    // 6. P1-1 regression: committed WaffleSignals net classes & diff pairs appear in autocomplete and validate cleanly.
    await page.evaluate(() => {
      const h = WaffleNavHost, doc = h.doc(), project = h.project();
      const nets = [...new Set(doc.items.map(i => i.net).filter(Boolean))];
      const pos = nets.find(n => n !== "GND") || nets[0];
      const neg = nets.find(n => n !== "GND" && n !== pos) || "GND";
      h.edit(() => {
        WaffleSignals.applyClasses(project, doc, {
          netClasses: {SignalModelPower: ["GND"]},
          diffPairs: [{name: "SignalModelDP", positive: pos, negative: neg}],
          diffPairClasses: {SignalModelHS: ["SignalModelDP"]}
        });
      });
    });
    assert.equal(await page.evaluate(() => !!WaffleRules.stored(WaffleNavHost.doc(), WaffleNavHost.project())?.netClasses?.SignalModelPower), false);
    dialog = await openRulesDialog(page);
    await dialog.locator(`[data-key="rule:${widthId}"]`).click();
    await dialog.getByRole("combobox", {name: "Where the object matches: object kind"}).selectOption("query");
    const sigInput = dialog.getByRole("textbox", {name: "Scope query"});
    const sigPopup = dialog.locator(".ui-select-list[data-completion]").first();
    await sigInput.fill("");
    await sigInput.pressSequentially("InNetClass('SignalModelP");
    await sigPopup.waitFor({state: "visible"});
    assert.equal(await sigPopup.locator(".ui-select-option[aria-selected='true'] .query-complete-label").textContent(), "SignalModelPower");
    await sigInput.press("Enter");
    assert.equal(await sigInput.inputValue(), "InNetClass('SignalModelPower')");
    await page.waitForFunction(() => {
      const el = document.querySelector("dialog[open] .rules-query-input");
      const b = document.querySelector("dialog[open] .rules-query-count");
      return el?.getAttribute("aria-invalid") === null && b && !b.hidden && /^[1-9]\d* match/.test(b.textContent);
    });
    await sigInput.fill("");
    await sigInput.pressSequentially("InDifferentialPair('SignalModelD");
    await sigPopup.waitFor({state: "visible"});
    assert.equal(await sigPopup.locator(".ui-select-option[aria-selected='true'] .query-complete-label").textContent(), "SignalModelDP");
    await sigInput.press("Enter");
    assert.equal(await sigInput.inputValue(), "InDifferentialPair('SignalModelDP')");
    await page.waitForFunction(() => {
      const el = document.querySelector("dialog[open] .rules-query-input");
      const b = document.querySelector("dialog[open] .rules-query-count");
      return el?.getAttribute("aria-invalid") === null && b && !b.hidden && /^[1-9]\d* match/.test(b.textContent);
    });
    await page.evaluate(() => WaffleDocViews.close("rules")); // the tab's ×, without saving

    assert.deepEqual(errors, [], "No uncaught page errors");
    console.log("PASS browser-rules-query-ui: dual-syntax autocomplete, live preview, cross-probe, dual-scope, field hints, signal-model/working classes, immediate nav persistence and butter.query=false");
  } finally {
    await page.close();
  }
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => ({
      ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"}),
      args: ["--allow-file-access-from-files"]
    }),
    browser => module.exports(browser),
    error => { console.error(error); process.exitCode = 1; }
  );
}
