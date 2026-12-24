"use strict";

// Every control in every surface the dialog geometry fixtures open has an accessible name: Chromium's accessibility
// tree, not a hand-rolled name algorithm. The dialog migrations dropped names that main had set with setAttribute
// ("aria-label"), which nothing caught. No two icon buttons shown together, there or in the whole window with its docks,
// floating panels and split panes open, share both their icon and their name. An exception is listed with its reason in
// accessible-names-allowed.json; the list may only shrink (an entry that no longer matches fails too).
// Run with NODE_PATH for Playwright Core and CHROME if needed; name a fixture group, or "window", to run it alone.
const assert = require("node:assert/strict");
const path = require("node:path");
const {chromium} = require("../support/playwright.cjs");
const {dumpSurface, unnamed, alike} = require("../support/accessible-names.cjs");
const geometry = require("./browser-dialog-geometry.cjs");

const allowed = require("./accessible-names-allowed.json");
const profile = geometry.profiles.find(item => item.id === "light");

// A control's stable description: its role, its element and its nearest caption (not its name, which is empty).
function controlHint({role, hint}) {
  const id = hint.attributes?.id && !/\d{3,}|-\d+$/.test(hint.attributes.id) ? `#${hint.attributes.id}` : "";
  const classes = (hint.classes || []).filter(name => !/^is-|^has-/.test(name)).map(name => `.${name}`).join("");
  return `${role} ${hint.tag}${id}${classes}${hint.caption ? ` "${hint.caption}"` : ""}`;
}

const alikeHints = controls => alike(controls).map(([{name}]) => `buttons with one icon and one name "${name}"`);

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

// What an element shows, then what it shows after a touch: the buttons of every row, not only of the one under the pointer.
async function dumps(page, session, selector) {
  const touch = on => page.evaluate(on => {
    if (on) document.documentElement.dataset.pointer = "touch"; else delete document.documentElement.dataset.pointer;
  }, on);
  const shown = [await dumpSurface(session, selector) || []];
  await touch(true);
  try { shown.push(await dumpSurface(session, selector) || []); }
  finally { await touch(false); }
  return shown;
}

async function audit(page, session, surface) {
  const selector = `[data-geometry-surface="${surface.id}"]`;
  const shown = await dumps(page, session, selector);
  // The rules editor replaces its pane on each tree selection, after the dialog has opened.
  if (surface.name === "Rules and constraints") {
    for (const name of ["Check selection", "PolygonConnect"]) {
      await page.locator(selector).getByRole("treeitem", {name, exact:true}).click();
      shown.push(...await dumps(page, session, selector + " .rules-pane"));
    }
  }
  const controls = shown.flat();
  const restored = RESTORED.filter(entry => entry.surface === surface.name &&
    controls.some(control => control.role === entry.role && control.name === entry.name));
  return {faults:[...new Set([...unnamed(controls).map(controlHint), ...shown.flatMap(alikeHints)])], restored};
}

// The whole window, once in each state that repeats a control: docks on every side with several groups, two searches,
// two tools docked and floating, the panels that list rows (two rows each), two floating panels, and two panes whose
// tabs overflow.
async function windows(page, session, report) {
  const settle = () => page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
  const look = async (action, ready) => {
    await page.locator(ready).first().waitFor();
    await settle();
    const shown = await dumps(page, session, "body");
    report.dialogs.push({name:"Window", context:"window", action, faults:[...new Set(shown.flatMap(alikeHints))], restored:[]});
  };
  const move = (id, target) => page.evaluate(([id, target]) => { WaffleDock.moveTo(id, target); }, [id, target]);
  const act = action => page.evaluate(action => { void WaffleNavHost.act(action); }, action);
  await page.evaluate(() => WaffleLazy.need(["WaffleDock", "WaffleButterEditor", "WaffleClipHistory", "WaffleQueryBuilder"]));

  await act("navigator-panel");
  await act("messages");
  await page.locator(".msg-panel").waitFor();
  await move("messages", {area:"bottom"});
  await look("docks, Navigator and Messages", ".msg-panel");

  await act("library-panel");
  await move("library", {area:"right"});
  for (const panel of [".panel-navp", ".panel-library"]) await page.locator(`${panel} .ui-search > input`).first().fill("R");
  await look("two searches", ".panel-library .ui-search-clear");

  for (const action of ["component-classes", "thermal-map"]) await act(action);
  const tools = page.locator("[data-tool-surface]");
  await tools.nth(1).waitFor();
  await look("two floating tools", "[data-tool-surface]");
  const ids = await tools.evaluateAll(list => list.map(tool => tool.dataset.toolSurface));
  await move(ids[0], {area:"right"});
  await move(ids[1], {area:"bottom"});
  await look("two docked tools", "[data-tool-surface]");
  for (const id of ids) await page.evaluate(id => WaffleToolSurface.get(id).close(), id);

  // Two links and two clips of unnamed tracks, whose automatic names are the same.
  await page.evaluate(async () => {
    WafflePrefs.set("butter.links", true);
    await WaffleLazy.need("WaffleLinksDesktop");
    const host = WaffleNavHost, ids = host.doc().items.filter(item => item.kind === "track" && WaffleLinkRecord.id(item.id)).map(item => item.id);
    for (const target of ids.slice(1, 3))
      await WaffleButterEditor.apply("butter.links.create", {sourceId:ids[0], url:WaffleLinks.format({projectId:host.project().id, objectId:target})});
    WaffleDock.reveal("properties");
    host.select([ids[0]], ids[0]);
  });
  await look("two links", "#inspector .intel-links .ui-row:nth-child(2)");
  await act("clipboard-panel");
  await page.evaluate(async () => {
    const host = WaffleNavHost, ids = host.doc().items.filter(item => item.kind === "track").map(item => item.id);
    for (const id of ids.slice(0, 2)) { host.select([id], id); await host.act("copy"); }
  });
  await look("two clips", ".clip-item:nth-child(2)");

  await page.evaluate(async () => {
    WafflePrefs.set("butter.savedViews", true);
    for (const name of ["Copper probe", "Whole board"]) await WaffleButterEditor.apply("butter.savedViews.capture", {name});
    await WaffleKeymap.command("butter.savedViews.panel").run();
  });
  await look("two saved views", ".panel-views [data-pane=views] .ui-row:nth-child(2)");

  await page.evaluate(async () => {
    WafflePrefs.set("butter.query", true);
    await WaffleKeymap.command("assist.design-query").run();
  });
  const query = page.locator(".panel-design-query");
  await query.locator(".intel-query-source").fill("track where width > 0.2 mm and layer = \"F.Cu\"");
  await query.getByRole("button", {name:"Builder", exact:true}).click();
  await look("a query with two conditions", ".qb-row:nth-child(2)");

  await move("clipboard", {area:"float", rect:{x:300, y:200, w:360, h:300}});
  await move("messages", {area:"float", rect:{x:700, y:200, w:480, h:300}});
  await look("two floating panels", ".dock-float:nth-child(2)");

  await page.evaluate(async () => {
    const project = Waffle.project("Sensor board", []);
    project.documents = Array.from({length:12}, (_, index) => Waffle.sheet("schematic", `Sheet number ${index + 1}`));
    await WaffleNavHost.replaceProject(project, {copy:true, force:true});
    await WaffleNavHost.act("split-toggle");
  });
  await page.locator('.pane-tabs[data-pane="1"]').waitFor();
  await page.evaluate(() => { for (const id of WaffleSplitTabs.groups[0].slice(0, 6)) WaffleSplitTabs.moveTab(0, 1, id); });
  await page.locator('.pane-tabs[data-pane="0"] .ui-tab-overflow:not([hidden])').waitFor();
  await look("two panes with more tabs than fit", '.pane-tabs[data-pane="1"] .ui-tab-overflow:not([hidden])');
}

// The surfaces the geometry suite opens, in its order: the shortcut surfaces and every dialog command of the four
// editors with the core fixtures on one page, then each other fixture group on a fresh page.
async function run(browser, only) {
  const report = {profile:profile.id, dialogs:[], unopened:[], errors:[], strays:[], controls:[], shortcuts:[],
    shortcutFailures:[], actionBatches:[], audit};
  const area = async (name, page, action) => {
    try { await action(); }
    catch (error) { report.errors.push(`${name}: ${error.message}`); }
    finally { await geometry.dismiss(page); }
  };
  for (const group of only ? [only] : ["window", ...geometry.fixtureGroups]) {
    const fixture = await geometry.openFixture(browser, profile), {page, session} = fixture;
    try {
      if (group === "core") {
        await area("shortcuts", page, () => geometry.shortcuts(page, session, profile, report));
        await area("dialogs", page, async () => {
          if (!await page.locator("#doc-name", {hasText:"Sensor board"}).isVisible()) await geometry.demo(page);
          await geometry.dialogs(page, session, report, {}, null, async () => {});
        });
      } else if (group === "window") {
        await area("window", page, async () => {
          await geometry.demo(page);
          await windows(page, session, report);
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
  const found = report.dialogs.flatMap(surface => surface.faults.map(control => ({surface:`${surface.context} / ${surface.action}`, control})));
  const key = entry => `${entry.surface}\n${entry.control}`;
  const permitted = new Set(allowed.map(key)), seen = new Set(found.map(key));
  const fresh = [...new Map(found.filter(entry => !permitted.has(key(entry))).map(entry => [key(entry), entry])).values()];
  const stale = only ? [] : allowed.filter(entry => !seen.has(key(entry)));
  const kept = new Set(report.dialogs.flatMap(surface => surface.restored));
  const dropped = only ? [] : RESTORED.filter(entry => !kept.has(entry));
  console.log(`${report.dialogs.length} surfaces, ${found.length} unnamed or alike controls (${allowed.length} allowed), ` +
    `${fresh.length} new, ${stale.length} stale allow-list entries, ${dropped.length} restored names missing`);
  for (const entry of fresh) console.error(`unnamed or alike: ${entry.surface} / ${entry.control}`);
  for (const entry of stale) console.error(`no longer a fault, remove from accessible-names-allowed.json: ${entry.surface} / ${entry.control}`);
  for (const entry of dropped) console.error(`restored name missing: ${entry.surface} / ${entry.role} "${entry.name}"`);
  for (const error of report.errors) console.error(error);
  if (!only) assert.ok(report.dialogs.length > 550, `the fixtures opened ${report.dialogs.length} surfaces`);
  assert.deepEqual(report.errors, [], "every fixture opened its surface");
  assert.deepEqual(fresh, [], "every control has an accessible name, and icon buttons that look alike say what they act on");
  assert.deepEqual(stale, [], "the allow-list holds only controls that still need it");
  assert.deepEqual(dropped, [], "the restored names are still there");
}

module.exports = run;
if (require.main === module) {
  (async () => {
    const browser = await chromium.launch({...(process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"}),
      args:["--allow-file-access-from-files"]});
    const start = Date.now();
    try { await run(browser, process.argv[2]); }
    finally {
      await browser.close();
      console.log(`accessible names: ${((Date.now() - start) / 1000).toFixed(1)} s (${path.basename(__filename)})`);
    }
  })().catch(error => { console.error(error); process.exitCode = 1; });
}
