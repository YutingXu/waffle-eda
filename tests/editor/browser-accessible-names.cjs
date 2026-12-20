"use strict";

// Every control in every surface the dialog geometry fixtures open has an accessible name: Chromium's accessibility
// tree, not a hand-rolled name algorithm. The dialog migrations dropped names that main had set with setAttribute
// ("aria-label"), which nothing caught. A control that had no name before them is listed with its reason in
// accessible-names-allowed.json; the list may only shrink (an entry that no longer matches fails too).
// Run with NODE_PATH for Playwright Core and CHROME if needed.
const assert = require("node:assert/strict");
const path = require("node:path");
const {chromium} = require("../support/playwright.cjs");
const {dumpSurface, unnamed} = require("../support/accessible-names.cjs");
const geometry = require("./browser-dialog-geometry.cjs");

const allowed = require("./accessible-names-allowed.json");
const profile = geometry.profiles.find(item => item.id === "light");

// A control's stable description: its role, its element and its nearest caption (not its name, which is empty).
function controlHint({role, hint}) {
  const id = hint.attributes?.id && !/\d{3,}|-\d+$/.test(hint.attributes.id) ? `#${hint.attributes.id}` : "";
  const classes = (hint.classes || []).filter(name => !/^is-|^has-/.test(name)).map(name => `.${name}`).join("");
  return `${role} ${hint.tag}${id}${classes}${hint.caption ? ` "${hint.caption}"` : ""}`;
}

// Keep a few exact names as well. A dialog title instead of a table heading, or a toggle named
// after every action in its summary, would otherwise pass the non-empty check.
const RESTORED = [
  {surface:"Keyboard shortcuts editor", role:"button", name:"Edit the context of Command+O: always"},
  {surface:"Release · Sensor interface", role:"button", name:"Add an output to Fabrication"},
  {surface:"Via fencing", role:"spinbutton", name:"Rows"},
  {surface:"Recover", role:"listbox", name:"Sensor interface (open)"},
  {surface:"Apply fab profile · Sensor board", role:"table", name:"Rule changes"},
  {surface:"Apply fab profile · Sensor board", role:"table", name:"Limits"},
  {surface:"Rules and constraints", role:"table", name:"Design rules"},
  {surface:"Rules and constraints", role:"table", name:"Check selection"},
  {surface:"Rules and constraints", role:"table", name:"Per object kind"},
  {surface:"Rules and constraints", role:"group", name:"How Auto (smart) decides"},
  {surface:"Inspect Parts", role:"table", name:"Sensor board"},
  {surface:"Pick-and-place centroids and rotation offsets", role:"table", name:"Placement preview"},
  {surface:"AI integration", role:"group", name:"Client configuration"},
  {surface:"AI integration", role:"DisclosureTriangle", name:"Client configuration"},
];

async function audit(page, session, surface) {
  const selector = `[data-geometry-surface="${surface.id}"]`;
  const controls = await dumpSurface(session, selector) || [];
  // The rules editor replaces its pane on each tree selection, after the dialog has opened.
  if (surface.name === "Rules and constraints") {
    for (const name of ["Check selection", "PolygonConnect"]) {
      await page.locator(selector).getByRole("treeitem", {name, exact:true}).click();
      controls.push(...await dumpSurface(session, selector + " .rules-pane"));
    }
  }
  const restored = RESTORED.filter(entry => entry.surface === surface.name &&
    controls.some(control => control.role === entry.role && control.name === entry.name));
  return {unnamed:unnamed(controls).map(controlHint), restored};
}

// The surfaces the geometry suite opens, in its order: the shortcut surfaces and every dialog command of the four
// editors with the core fixtures on one page, then each other fixture group on a fresh page.
async function run(browser) {
  const report = {profile:profile.id, dialogs:[], unopened:[], errors:[], strays:[], controls:[], shortcuts:[],
    shortcutFailures:[], actionBatches:[], audit};
  const area = async (name, page, action) => {
    try { await action(); }
    catch (error) { report.errors.push(`${name}: ${error.message}`); }
    finally { await geometry.dismiss(page); }
  };
  for (const group of geometry.fixtureGroups) {
    const fixture = await geometry.openFixture(browser, profile), {page, session} = fixture;
    try {
      if (group === "core") {
        await area("shortcuts", page, () => geometry.shortcuts(page, session, profile, report));
        await area("dialogs", page, async () => {
          if (!await page.locator("#doc-name", {hasText:"Sensor board"}).isVisible()) await geometry.demo(page);
          await geometry.dialogs(page, session, report, {}, null, async () => {});
        });
      } else {
        await area(`fixture group ${group}`, page, async () => {
          await geometry.demo(page);
          await geometry.prepareDialogProject(page);
          await geometry.dialogFixtures(page, session, report, group, async () => {});
        });
      }
    } finally {
      await fixture.context.close();
      report.errors.push(...fixture.errors);
    }
  }
  const found = report.dialogs.flatMap(surface => surface.unnamed.map(control => ({surface:`${surface.context} / ${surface.action}`, control})));
  const key = entry => `${entry.surface}\n${entry.control}`;
  const permitted = new Set(allowed.map(key)), seen = new Set(found.map(key));
  const missing = [...new Map(found.filter(entry => !permitted.has(key(entry))).map(entry => [key(entry), entry])).values()];
  const stale = allowed.filter(entry => !seen.has(key(entry)));
  const kept = new Set(report.dialogs.flatMap(surface => surface.restored));
  const dropped = RESTORED.filter(entry => !kept.has(entry));
  console.log(`${report.dialogs.length} surfaces, ${found.length} unnamed controls (${allowed.length} allowed), ` +
    `${missing.length} new, ${stale.length} stale allow-list entries, ${dropped.length} restored names missing`);
  for (const entry of missing) console.error(`unnamed: ${entry.surface} / ${entry.control}`);
  for (const entry of stale) console.error(`no longer unnamed, remove from accessible-names-allowed.json: ${entry.surface} / ${entry.control}`);
  for (const entry of dropped) console.error(`restored name missing: ${entry.surface} / ${entry.role} "${entry.name}"`);
  for (const error of report.errors) console.error(error);
  assert.ok(report.dialogs.length > 550, `the fixtures opened ${report.dialogs.length} surfaces`);
  assert.deepEqual(report.errors, [], "every fixture opened its surface");
  assert.deepEqual(missing, [], "every control in an opened surface has an accessible name");
  assert.deepEqual(stale, [], "the allow-list holds only controls that are still unnamed");
  assert.deepEqual(dropped, [], "the restored names are still there");
}

module.exports = run;
if (require.main === module) {
  (async () => {
    const browser = await chromium.launch({...(process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"}),
      args:["--allow-file-access-from-files"]});
    const start = Date.now();
    try { await run(browser); }
    finally {
      await browser.close();
      console.log(`accessible names: ${((Date.now() - start) / 1000).toFixed(1)} s (${path.basename(__filename)})`);
    }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
