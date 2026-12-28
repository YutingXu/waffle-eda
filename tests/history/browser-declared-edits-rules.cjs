"use strict";
// Rule, check and project-record edits that declare what they change, each run with strict journal
// verification, then undone and redone (tests/support/declared-edits.cjs): DRC waivers and fixes,
// rule sets and constraints, ERC options, the change order, annotation, fab presets and profiles.
const assert = require("node:assert/strict");
const {open, step, caught} = require("../support/declared-edits.cjs");

// Clicks the first visible button with this text inside the container (default: the top open dialog).
const press = (page, text, within = "dialog[open]") => page.evaluate(({text, within}) => {
  const roots = [...document.querySelectorAll(within)].reverse();
  for (const root of roots) for (const b of root.querySelectorAll("button")) {
    const label = (b.textContent || "").trim();
    if ((label === text || label.startsWith(text)) && !b.disabled && b.getClientRects().length) { b.click(); return; }
  }
  throw Error("No button “" + text + "” in " + within);
}, {text, within});
const closeDialogs = page => page.evaluate(() => { for (const d of document.querySelectorAll("dialog[open]")) d.close(); });
const need = (page, names) => page.evaluate(names => WaffleLazy.need(names), names);
const pause = (page, ms = 120) => page.waitForTimeout(ms);

// Two parallel tracks of different nets 0.05 mm apart: a clearance violation and two net antennae.
const closeTracks = () => {
  const h = WaffleNavHost, d = h.doc();
  d.items.push({kind: "track", id: "t1", net: "A1", layer: "Top", width: .25, points: [[5, 25], [15, 25]]},
    {kind: "track", id: "t2", net: "B2", layer: "Top", width: .25, points: [[5, 25.3], [15, 25.3]]});
  WaffleJournal.record(h.project());
};
const violations = async page => {
  await page.evaluate(async () => { await WaffleLazy.need(["WaffleDRCView", "WaffleDRCWaivers", "WaffleDRCFixesUI", "WaffleDRCInspector", "WaffleRules", "WaffleWaivers"]); await WaffleDRCView.check(); });
  await page.waitForFunction(() => WaffleDRCView.violations(WaffleNavHost.doc().id).length + (WaffleDRCView.waived(WaffleNavHost.doc().id) || []).length > 0);
};
const pick = type => { globalThis.__v = WaffleDRCView.violations(WaffleNavHost.doc().id).find(v => v.type === type) || (() => { throw Error("No " + type + " violation"); })(); };

async function waivers(browser) {
  const page = await open(browser, {setup: closeTracks});
  try {
    await violations(page);
    // Waive… on a violation, from the marker's dialog.
    await step(page, "waive a violation", async () => {
      await page.evaluate(pick, "clearance");
      await page.evaluate(async () => { await WaffleDRCWaivers.waiveDialog(WaffleNavHost, globalThis.__v); });
      await page.locator("dialog.drc-waive-dialog[open] textarea").fill("checked");
      await press(page, "Waive", "dialog.drc-waive-dialog[open]");
    });
    // The waivers dialog: Remove one, then (after undo brought it back) Remove All.
    await violations(page);
    await step(page, "remove a waiver", async () => { await page.evaluate(async () => { await WaffleDRCWaivers.manage(WaffleNavHost); }); await press(page, "Remove", "dialog.drc-waivers-dialog[open] .ui-row"); await closeDialogs(page); });
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await step(page, "remove all waivers", async () => {
      await page.evaluate(async () => { await WaffleDRCWaivers.manage(WaffleNavHost); });
      await press(page, "Remove all", "dialog.drc-waivers-dialog[open]");
      await press(page, "Remove all");
      await page.locator("dialog.drc-waivers-dialog[open]").waitFor({state: "detached"});
    });
    await page.evaluate(() => WaffleNavHost.act("undo"));
    // The violation inspector removes the waiver of a waived violation.
    await violations(page);
    await step(page, "remove a waiver in the inspector", async () => {
      await page.evaluate(() => { const d = WaffleNavHost.doc(), w = WaffleDRCView.waived(d.id)[0]; WaffleDRCInspector.open(WaffleNavHost, w.violation || w); });
      await press(page, "Remove Waiver", ".drc-insp");
    });
    await page.evaluate(() => WaffleNavHost.act("undo"));
    // A waiver whose violation got worse turns stale: Keep re-baselines it, Remove Stale removes it.
    await page.evaluate(() => { const h = WaffleNavHost, d = h.doc(), t = d.items.find(i => i.id === "t2"); h.edit(() => { t.points = [[5, 25.28], [15, 25.28]]; }, "closer", [t]); });
    await violations(page);
    const stale = async () => { await violations(page); await page.waitForFunction(() => { const d = WaffleNavHost.doc(); return WaffleDRCWaivers.list(d, WaffleDRCView.violations(d.id).concat(WaffleDRCView.waived(d.id) || [])).some(w => w.state === "stale"); }); };
    await stale();
    await step(page, "keep a stale waiver", async () => { await page.evaluate(async () => { await WaffleDRCWaivers.manage(WaffleNavHost); }); await press(page, "Keep", "dialog.drc-waivers-dialog[open]"); await closeDialogs(page); });
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await stale();
    await step(page, "remove stale waivers", async () => { await page.evaluate(async () => { await WaffleDRCWaivers.manage(WaffleNavHost); }); await press(page, "Remove stale", "dialog.drc-waivers-dialog[open]"); await closeDialogs(page); });
  } finally { await page.close(); }
}

// One fix of each kind the fix list offers, applied from the popover a marker opens.
async function fixes(browser) {
  const page = await open(browser, {setup: () => {
    const h = WaffleNavHost, d = h.doc(), p = h.project(), def = p.library.find(x => x.id === "std-r");
    // No courtyard in the footprint, so that the opt-in courtyard check offers to add one.
    delete def.footprint.courtyard; def.footprint.shapes = def.footprint.shapes.filter(s => s.style !== "courtyard");
    d.items.push({kind: "track", id: "t1", net: "A1", layer: "Top", width: .25, points: [[5, 25], [15, 25]]},
      {kind: "track", id: "t2", net: "B2", layer: "Top", width: .25, points: [[5, 25.4], [15, 25.4]]},
      {kind: "track", id: "thin", net: "A2", layer: "Top", width: .02, points: [[30, 5], [36, 5]]},
      {kind: "via", id: "ring", net: "B1", layer: "Multi", x: 33, y: 12, diameter: .34, drill: .3},
      {kind: "graphic", id: "silk", layer: "Silk", width: .15, points: [[8, 10], [12, 10]]},
      {kind: "track", id: "stub", net: "A1", layer: "Top", width: .25, points: [[6, 10], [6, 14], [8, 14]]},
      {kind: "track", id: "stub2", net: "B1", layer: "Top", width: .25, points: [[14, 10], [14, 14], [16, 14]]});
    WafflePref.set("checks.courtyard", true);
    WaffleJournal.record(p);
  }});
  try {
    const fix = (label, type, id, fixId) => step(page, label, async () => {
      await violations(page);
      await page.waitForFunction(({type, id}) => WaffleDRCView.violations(WaffleNavHost.doc().id).some(v => v.type === type && v.id === id), {type, id});
      await page.evaluate(async ({type, id, fixId}) => {
        await WaffleLazy.need("WaffleUIKit");
        const h = WaffleNavHost, d = h.doc(), v = WaffleDRCView.violations(d.id).find(v => v.type === type && v.id === id);
        const rules = WaffleRules.stored(d, h.project()) || WaffleRules.defaults();
        const f = WaffleDRCFixes.fixesFor(d, h.defs(), rules, v).find(f => f.id.startsWith(fixId)) || (() => { throw Error("No fix " + fixId); })();
        if (!WaffleDRCFixesUI.offer(h, v, {x: 400, y: 300})) throw Error("No fix offered for " + type);
        const b = [...document.querySelectorAll(".drc-fix-pop .ui-row")].find(b => b.querySelector(".ui-row-title").textContent === f.label) || (() => { throw Error("No button for " + f.label); })();
        b.click();
      }, {type, id, fixId});
    });
    await fix("fix: reduce a track's width", "clearance", "t1", "width-");
    await fix("fix: set the minimum width", "width", "thin", "minw-");
    await fix("fix: enlarge a via's land", "annularRing", "ring", "via-");
    await fix("fix: trim a stub", "netAntennae", "stub", "trim-");
    await fix("fix: delete a stub track", "netAntennae", "stub2", "delete-");
    // The clipped line keeps its id on the first piece and gains a second piece after it.
    await fix("fix: clip a silk line at a pad", "silkToMask", "silk", "clip-");
    // A footprint fix edits the library definition (and its mirrored copies).
    await fix("fix: add a courtyard to the footprint", "courtyard", "br", "court-");
  } finally { await page.close(); }
}

// Rule sets (project presets and the board's sets), a constraint cell and the ERC options.
async function ruleRecords(browser) {
  // Enough nets for the Constraint manager to scroll.
  const page = await open(browser, {setup: () => {
    for (let i = 0; i < 150; i++) WaffleNavHost.doc().items.push({kind: "track", id: "net" + i, net: "N" + i, layer: "Top", width: .25, points: [[1, 40 + i], [3, 40 + i]]});
    WaffleJournal.record(WaffleNavHost.project());
  }});
  try {
    await need(page, ["WaffleRuleSets", "WaffleRuleGroups", "WaffleRules", "WaffleProjectRules", "WaffleConstraints", "WaffleERC"]);
    await page.evaluate(() => { globalThis.prompt = () => "House rules"; WaffleNavHost.act("rule-sets"); });
    const sets = "dialog.rset-dialog[open]";
    await page.locator(sets).waitFor();
    await press(page, "Fab and library presets", sets);
    await step(page, "rule sets: save the board rules as a set", async () => {
      await press(page, "Save board rules", sets);
      await page.locator(sets).getByRole("textbox", {name: "Rule set name"}).press("Enter");
    });
    await step(page, "rule sets: make a set active", () => press(page, "Make active", sets));
    await step(page, "rule sets: add a set to the board", () => press(page, "Add to board", sets));
    const menu = async (button, item) => {
      await page.locator(sets + ' button[aria-label="' + button + '"]').click();
      await page.locator(".nav-menu [role=menuitem], .nav-menu button").filter({hasText: item}).first().click();
    };
    await step(page, "rule sets: delete a set", () => menu("Library preset actions", "Delete"));
    await press(page, "Board sets", sets);
    await step(page, "board rule sets: create a set", async () => { await page.locator(sets + ' button[aria-label="New rule set"]').click(); await page.locator(sets + ' input[aria-label="Rule set name"]').fill("Bench"); await page.keyboard.press("Enter"); });
    await step(page, "board rule sets: duplicate a set", () => menu("Board set actions", "Duplicate"));
    await closeDialogs(page);
    // A constraint cell is a rule: the edit stores the board's rules.
    await page.evaluate(() => WaffleNavHost.act("constraints"));
    const cell = page.locator('.cm-tool tr[data-key="A1"] td.editable[data-c="widthMax"]');
    await cell.waitFor();
    await step(page, "constraints: set a cell", async () => {
      await cell.evaluate(td => td.dispatchEvent(new MouseEvent("dblclick", {bubbles: true})));
      const field = page.locator(".cm-tool input[data-grid-editing]"), size = page.viewportSize();
      await field.fill("0.5");
      // The rows follow the height of the sheet; the one being typed in stays, with the keyboard.
      const height = () => page.evaluate(() => document.querySelector(".cm-tool .ui-sheet-wrap").clientHeight), before = await height();
      await page.setViewportSize({width: size.width, height: 480});
      await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(done)))));
      assert.ok(await height() < before, "the sheet is shorter");
      assert.equal(await page.evaluate(() => document.activeElement.matches("[data-grid-editing]") && document.activeElement.value), "0.5", "a resize keeps the open cell");
      await page.setViewportSize(size);
      // It also stays while it is scrolled out of view, and its taller row changes nothing for the others.
      const scrolled = await page.evaluate(async () => {
        const wrap = document.querySelector(".cm-tool .ui-sheet-wrap"), tall = wrap.scrollHeight, seen = [];
        for (let top = 0; top <= 1200; top += 20) {
          wrap.scrollTop = top;
          await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
          const field = document.activeElement;
          seen.push(field.matches("[data-grid-editing]") && field.value === "0.5" && Math.abs(wrap.scrollHeight - tall) < 40);
        }
        return {steps: seen.length, kept: seen.filter(Boolean).length, away: document.activeElement.getBoundingClientRect().bottom < wrap.getBoundingClientRect().top};
      });
      assert.deepEqual(scrolled, {steps: 61, kept: 61, away: true}, "scrolling keeps the open cell and the height of the sheet");
      await page.keyboard.press("Enter");
    });
    await closeDialogs(page);
    // Messages outlives the compiling tab. Batch checks also publish results
    // from a read-only context. Each Options click must start a fresh edit.
    await need(page, ["WaffleChecks", "WaffleERCUI", "WaffleRules", "WaffleMessages", "WaffleUIKit"]);
    const erc = "dialog.erc-options[open]";
    for (const source of ["erc", "compile", "batch"]) {
      await page.evaluate(async source => {
        const h = WaffleNavHost;
        if (source === "erc") return h.act("erc");
        if (source === "compile") {
          h.act("compile");
          await h.selectDocument("sheet");
        } else await WaffleChecks.checkDesign(h, {domains: ["schematic"]});
        [...document.querySelectorAll(".msg-head button")].find(b => b.textContent.trim() === "Options…").click();
      }, source);
      await page.locator(erc).waitFor();
      await step(page, "ERC options via " + source, async () => {
        await page.evaluate(erc => {
          const buttons = [...document.querySelectorAll(erc + " button")];
          buttons.find(b => b.textContent.trim() === "Fatal error" && b.getAttribute("aria-pressed") !== "true" && b.getAttribute("aria-checked") !== "true").click();
        }, erc);
        await page.locator(erc).getByRole("button", {name: "Save", exact: true}).click();
      });
    }
  } finally { await page.close(); }
}

// The change order: Execute (parts and nets arrive on an empty board), Never sync, Sync again and
// Forget sync history.
async function changeOrder(browser) {
  const page = await open(browser, {setup: () => { const h = WaffleNavHost; h.doc().items = []; WaffleJournal.record(h.project()); }});
  try {
    const eco = ".eco-dialog";
    await page.evaluate(() => WaffleNavHost.act("eco"));
    await page.locator(eco + " button", {hasText: "Execute"}).first().waitFor();
    const settings = async () => { await page.evaluate(() => document.querySelector("button.eco-gear").click()); await pause(page, 200); };
    await step(page, "ECO: never sync a change", () => press(page, "Never sync", eco));
    await settings();
    await step(page, "ECO: sync a change again", () => press(page, "Sync again", eco));
    // Back to changes is the same head command, in the tool's tab strip.
    await settings();
    await press(page, "Re-compare", eco);
    await step(page, "ECO: execute the change order", async () => {
      await press(page, "Validate changes", eco);
      await press(page, "Execute", eco);
      // Notes on the changes ask for a second click.
      if (await page.evaluate(() => !WaffleNavHost.doc().items.length)) await press(page, "Execute", eco);
    });
    // Executing closes the change order; it opens again on the board that now has a sync history.
    await page.evaluate(() => WaffleNavHost.act("eco"));
    await page.locator("button.eco-gear").waitFor();
    await settings();
    await step(page, "ECO: forget the sync history", () => press(page, "Forget sync history", eco));
  } finally { await page.close(); }
}

// Annotation: the dialog's Accept and the quiet command; mentions of a renumbered part follow it.
async function annotation(browser) {
  const unannotated = () => {
    const h = WaffleNavHost, p = h.project(), s = p.documents.find(d => d.kind === "schematic");
    for (const i of s.items) if (i.kind === "part") i.ref = "R?";
    s.items.push({id: "todo", kind: "frame", x: 30, y: 30, w: 20, h: 10, widget: {type: "todo", state: {rows: [{id: "r1", text: "check @R? first", done: false}]}}});
    WaffleJournal.record(p);
  };
  for (const quiet of [false, true]) {
    const page = await open(browser, {setup: unannotated});
    try {
      await page.evaluate(() => WaffleNavHost.selectDocument("sheet"));
      if (quiet) await step(page, "annotate quietly", async () => { await page.evaluate(() => WaffleNavHost.act("annotate-quiet")); await page.waitForFunction(() => !WaffleNavHost.project().documents[0].items.some(i => i.ref === "R?")); });
      else {
        await page.evaluate(() => WaffleNavHost.act("annotate"));
        await page.getByRole("dialog", {name: "Annotate schematics", exact: true}).waitFor();
        await press(page, "Update change list");
        await step(page, "annotate: accept changes", () => press(page, "Annotate"));
      }
    } finally { await page.close(); }
  }
}

// A fab preset and a fab profile: rules, via templates and the board's record of the preset.
async function fab(browser) {
  const page = await open(browser);
  try {
    await page.evaluate(() => WaffleNavHost.act("fab-preset"));
    await page.locator("dialog.fps-dialog[open]").waitFor();
    await step(page, "apply a fab preset", () => press(page, "Apply profile", "dialog.fps-dialog[open]"));
    await closeDialogs(page);
    await page.evaluate(() => WaffleNavHost.act("fabProfiles"));
    await page.locator("dialog.fab-profiles-dialog[open]").waitFor();
    await step(page, "apply a fab profile", () => press(page, "Apply profile", "dialog.fab-profiles-dialog[open]"));
  } finally { await page.close(); }
}

async function test(browser) {
  await changeOrder(browser);
  await annotation(browser);
  await fab(browser);
  await waivers(browser);
  await fixes(browser);
  await ruleRecords(browser);
}
module.exports = test;
if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})})
    .then(async browser => { try { await test(browser); console.log("ok - declared rule and check edits"); } finally { await browser.close(); } })
    .catch(e => { console.error(e); process.exit(1); });
}
