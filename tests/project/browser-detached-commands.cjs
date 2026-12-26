"use strict";
// What a person can do in a detached window (issue 879), in two real windows of one folder project with two sheets and
// two boards:
//   1. every command about the whole project (keymap.js PROJECT_COMMANDS) goes to the main window, which comes to the
//      front with the document and the selection it was started on, after the edits made before it;
//   2. what stands in the main window's way there is named in both windows;
//   3. every change that belongs to the window's document is taken, and both windows show it; any other is refused;
//   4. nothing placed there takes a designator that another sheet has;
//   5. the window keeps its project, and Close document gives its tab back.
// Run: node tests/project/browser-detached-commands.cjs (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict");
const {twoWindows} = require("../support/browser-two-windows.cjs");

// what: names the wait when it fails, with what the window said.
const later = (page, test, arg, what = String(test)) => page.waitForFunction(test, arg, {timeout: 15000})
  .catch(async error => { throw Error(what + "\nsaid: " + JSON.stringify(await page.evaluate(() => window.__said)), {cause: error}); });
// The two windows hold the same document, library and project records.
async function agree(t, w, what) {
  const show = p => p.evaluate(id => {
    const h = WaffleNavHost, {documents, ...rest} = h.project(), sorted = (_, v) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : 1)) : v;
    return JSON.stringify({...rest, units: h.units(), document: documents.find(d => d.id === id)}, sorted);
  }, w.tab);
  const until = Date.now() + 15000;
  let main, own;
  do { [main, own] = [await show(t.main), await show(w.page)]; } while (main !== own && Date.now() < until);
  if (own !== main) { let n = 0; while (own[n] === main[n]) n++; assert.fail(what + ": the windows differ: " + own.slice(Math.max(0, n - 80), n + 120) + "\nmain: " + main.slice(Math.max(0, n - 80), n + 120)); }
  assert.equal(own, main, what + ": both windows show the same design");
}
const clear = page => page.evaluate(() => { for (const d of document.querySelectorAll("dialog[open]")) d.close(); WaffleNavHost.setTool("select"); });
// The designators that two parts on the main window's sheets have.
const repeated = page => page.evaluate(() => {
  const refs = WaffleNavHost.project().documents.filter(d => d.kind === "schematic").flatMap(d => d.items.filter(i => i.kind === "part").map(i => i.ref));
  return refs.filter((ref, n) => refs.indexOf(ref) !== n);
});

async function documents(t) {
  return t.main.evaluate(async () => {
    const h = WaffleNavHost, p = h.project(), sheet = p.documents.find(d => d.kind === "schematic"), board = h.documentRefs().find(d => d.kind === "pcb");
    await h.selectDocument(board.id);
    const second = Waffle.projectSheet(p, "Second sheet", sheet), other = {...Waffle.clone(h.doc()), id: Waffle.id(), name: "Second board"};
    for (const i of other.items) i.id = Waffle.id();
    second.items.push({...Waffle.clone(sheet.items.find(i => i.kind === "part")), id: Waffle.id(), ref: "X90"});
    h.edit(() => p.documents.push(second, other), "Add documents", [second, other].map(doc => ({doc, items: [], fields: true})));
    for (const id of [second.id, other.id]) await h.selectDocument(id);
    await h.selectDocument(sheet.id);
    return {sheet: sheet.id, board: board.id, second: second.id, other: other.id};
  });
}

// 1: each command, as its menu row starts it. The main window's own start of it is recorded, not run.
async function handedOver(t, w) {
  const commands = await w.page.evaluate(() => {
    const ids = new Set([...document.querySelectorAll(".menu-items [data-action]")].map(b => b.dataset.action));
    for (const c of WaffleKeymap.commands()) ids.add(c.action || c.id);
    return [...ids].filter(a => WaffleKeymap.wholeProject(a, "main")).map(action => ({action, here: WaffleKeymap.wholeProject(action, "here")}));
  });
  assert.ok(commands.length > 50, "the declared commands are in the app's own lists: " + commands.length);
  await t.main.evaluate(() => {
    const h = WaffleNavHost, act = h.act;
    window.__asked = [];
    h.act = action => { window.__asked.push({action, document: h.currentId(), selection: [...h.selection()], label: h.docById(h.currentId())?.items.some(i => i.text === action)}); };
    window.__runAgain = () => { h.act = act; };
  });
  const start = await t.main.evaluate(() => WaffleNavHost.currentId());
  assert.notEqual(start, w.tab, "the main window shows another document");
  const third = new Set(commands.filter((_, n) => n % 3 === 0).map(c => c.action));
  for (const {action, here} of commands) {
    await t.main.evaluate(async id => { await WaffleNavHost.selectDocument(id); window.__asked.length = 0; }, start);
    t.log.length = 0;
    // Two edits first, the second of which waits for the first: the command waits for both. (Every third command.)
    const [selection, refused] = await w.page.evaluate(({action, edited}) => {
      const h = WaffleNavHost, chosen = h.doc().items.find(i => i.kind === "part");
      for (const text of edited ? ["first", action] : []) {
        const label = {id: Waffle.id(), kind: "netlabel", x: 0, y: -50.8, text};
        h.edit(() => h.doc().items.push(label), "Add label", [label]);
      }
      h.select([chosen.id], chosen.id);
      const refused = h.refusal(action);
      h.act(action);
      return [[chosen.id], refused];
    }, {action, edited: here && third.has(action)});
    if (refused) continue;
    await later(t.main, () => window.__asked.length > 0, null, action + " reaches the main window");
    const [asked] = await t.main.evaluate(() => window.__asked);
    assert.equal(asked.action, action);
    assert.ok(t.log.some(row => row.operation === "apply-layout" && row.focused === "main"), action + " brings the main window forward");
    if (here) assert.deepEqual([asked.document, asked.selection], [w.tab, selection], action + " starts on the document and selection it was started on");
    else assert.equal(asked.document, start, action + " leaves the main window's document");
    if (here && third.has(action)) assert.ok(asked.label, action + " runs after the edits made before it");
  }
  await t.main.evaluate(id => { window.__runAgain(); return WaffleNavHost.selectDocument(id); }, start);
  await agree(t, w, "after the commands");
}

// 2: the person is told which dialog of the main window is in the way.
async function blocked(t, w) {
  const reason = "Close “Edit symbol” in the main window first.";
  await t.main.evaluate(() => WaffleShell.dialog({title: "Edit symbol", body: [document.createElement("p")], actions: [{label: "Close", role: "dismiss"}]}));
  await Promise.all([t.said(w.page), t.said(t.main)]);
  await w.page.evaluate(() => WaffleNavHost.act("find-replace"));
  await later(w.page, reason => window.__said.includes(reason), reason);
  assert.ok((await t.said(t.main)).includes(reason), "the main window says it too");
  assert.equal(await t.main.evaluate(() => document.querySelectorAll("dialog[open]").length), 1, "nothing opens behind the dialog");
  await clear(t.main);
}

// 3: the project's records of the work on a document are the window's to change, on a sheet and on a board. The project's
// other fields and documents are not, and the refusal takes the change back.
const RECORDS = {review: {version: 1, threads: []}, signals: {version: 1}, insights: {seen: "x"}, simulation: {version: 1}, numericExpressions: {version: 1, entries: []},
  ruleSets: {version: 1, sets: []}, componentFamilies: [], blobs: {}};
async function records(t, w, others) {
  await w.page.evaluate(() => WaffleLazy.need(["WaffleProjectRules", "WaffleRuleSets", "WaffleSignals"]));
  for (const [field, value] of Object.entries(RECORDS)) {
    await w.page.evaluate(([field, value]) => { const p = WaffleNavHost.project(); WaffleNavHost.edit(() => { p[field] = value; }, "Edit " + field, [{fields: true}]); }, [field, value]);
    await later(t.main, field => WaffleNavHost.project()[field], field, field + " is taken");
  }
  await w.page.evaluate(() => { const p = WaffleNavHost.project(); WaffleNavHost.edit(() => WaffleProjectRules.edit(p, book => { book.list.push({id: Waffle.id(), type: "ercNetScope", name: "Scope of " + WaffleNavHost.doc().name, enabled: true, priority: 1, scope: WaffleDesignQueryRecord.selector("all"), where: "schematic", netScope: "global"}); }), "Edit rules", [{fields: true}]); });
  await later(t.main, () => WaffleNavHost.project().rules);
  await agree(t, w, "after the records");
  for (const [what, change] of [["a project field", p => { p.outputJobs = [{name: "Job", outputs: []}]; }], ["another document", p => { p.documents.push(Waffle.projectSheet(p, "Loose sheet", p.documents[0])); }]]) {
    await t.said(w.page);
    await w.page.evaluate(change => { const p = WaffleNavHost.project(); WaffleNavHost.edit(() => (0, eval)("(" + change + ")")(p), "Edit", [{fields: true}]); }, String(change));
    await later(w.page, () => window.__said.includes("This changes more than the document in this window. Do it in the main window."));
    await agree(t, w, "after " + what + " was refused");
  }
  assert.equal(await t.main.evaluate(() => WaffleNavHost.project().documents.length), others, "no loose document reached the project");
  const units = await t.main.evaluate(() => WaffleNavHost.units());
  await w.page.evaluate(() => WaffleNavHost.act("toggle-units"));
  await later(t.main, units => WaffleNavHost.units() !== units, units);
  await agree(t, w, "after the units changed");
}

// 3 and 4: what a person places on the detached sheet.
async function placing(t, w) {
  const at = await w.page.evaluate(() => { const r = document.querySelector("canvas").getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; });
  let n = 0;
  const place = async (start, arg, what) => {
    const items = await w.page.evaluate(() => WaffleNavHost.doc().items.length);
    await w.page.evaluate(start, arg);
    await later(w.page, () => WaffleNavHost.tool() !== "select");
    await w.page.mouse.click(at[0] - 240 + 80 * (n % 7), at[1] - 160 + 80 * Math.floor(n++ / 7));
    await later(w.page, items => WaffleNavHost.doc().items.length > items, items, what + " is placed");
    await clear(w.page);
    await agree(t, w, "after " + what);
    assert.deepEqual(await repeated(t.main), [], what + " takes no designator of another sheet");
  };
  for (const id of await w.page.evaluate(() => WaffleNavHost.project().library.map(d => d.id)))
    await place(id => { WaffleNavHost.placeDef(WaffleNavHost.defs().get(id), "schematic"); }, id, "a part (" + id + ")");
  // The other sheet gains a part meanwhile.
  await t.main.evaluate(() => { const h = WaffleNavHost, p = h.project(), doc = h.doc(), def = p.library[0], part = Waffle.instantiate(p, def, [0, 0], 0); h.edit(() => doc.items.push(part), "Place", [part]); });
  await agree(t, w, "after a part on the other sheet");
  await place(() => { const h = WaffleNavHost; h.placeDef(h.project().library[0], "schematic"); }, null, "a part after one on the other sheet");
  // A part whose definition the project does not have yet, and the same tool ended before it placed one.
  const library = () => t.main.evaluate(() => WaffleNavHost.project().library.length), held = await library();
  await w.page.evaluate(() => WaffleNavHost.act("generic-ferrite"));
  await later(w.page, () => WaffleNavHost.tool() === "place");
  await w.page.keyboard.press("Escape");
  await later(w.page, () => WaffleNavHost.tool() === "select");
  assert.equal(await library(), held, "a generic part that was not placed leaves no definition");
  await place(() => { WaffleNavHost.act("generic-ferrite"); }, null, "a generic part");
  assert.equal(await library(), held + 1, "the first one placed brings its definition");
  // A sheet symbol with a new sheet: one edit, which the main window takes with its sheet.
  const sheets = await t.main.evaluate(() => WaffleNavHost.project().documents.length);
  await place(async () => {
    WaffleNavHost.act("sch-sheet-symbol");
    while (!document.querySelector("dialog[open] select")) await new Promise(requestAnimationFrame);
    const d = document.querySelector("dialog[open]"), choice = [...d.querySelectorAll("select")].find(s => [...s.options].some(o => o.value === "*new"));
    if (choice.options.length < 2) throw Error("The dialog offers the project's other sheets.");
    choice.value = "*new"; choice.dispatchEvent(new Event("change", {bubbles: true}));
    d.querySelector(".primary, [data-role=primary], .ui-button[data-variant=primary]").click();
  }, null, "a sheet symbol with a new sheet");
  assert.equal(await t.main.evaluate(() => WaffleNavHost.project().documents.length), sheets + 1);
  assert.ok(await t.main.evaluate(id => { const p = WaffleNavHost.project(), d = p.documents.find(d => d.id === id); return d.items.filter(i => i.kind === "sheetsymbol").every(i => p.documents.some(d => d.id === i.sheet)); }, w.tab), "its sheet is in the project");
  // An edit that takes a designator of another sheet is refused as a whole.
  const taken = await t.main.evaluate(() => WaffleNavHost.doc().items.find(i => i.kind === "part").ref), parts = await w.page.evaluate(() => WaffleNavHost.doc().items.length);
  await w.page.evaluate(ref => { const h = WaffleNavHost, part = {...Waffle.clone(h.doc().items.find(i => i.kind === "part")), id: Waffle.id(), ref}; h.edit(() => h.doc().items.push(part), "Place", [part]); }, taken);
  await later(w.page, taken => window.__said.some(text => text.includes(taken)), taken);
  assert.equal(await w.page.evaluate(() => WaffleNavHost.doc().items.length), parts, "the refused part is taken back");
  assert.deepEqual(await repeated(t.main), []);
}

// 5: nothing replaces the project of a detached window; closing its document gives the tab back.
async function keeps(t, w) {
  for (const [what, leave] of [["another project", async () => { const h = WaffleNavHost; await h.replaceProject({...Waffle.clone(h.project()), id: "another"}, {force: true, dirty: false}); }],
    ["a second open project", async () => { const h = WaffleNavHost; await h.openProject({...Waffle.clone(h.project()), id: "another"}, {}); }]]) {
    await t.said(w.page);
    await w.page.evaluate(leave).catch(() => {});
    assert.deepEqual(await w.page.evaluate(() => [WaffleProjectWindowClient.isMirror(), WaffleNavHost.project().id !== "another", WaffleNavHost.currentId()]), [true, true, w.tab], "the window keeps its project: " + what);
    assert.ok((await t.said(w.page)).includes("Open, create and close projects in the main window."), what + " says where");
  }
  const closed = w.page.waitForEvent("close");
  await w.page.evaluate(() => { WaffleNavHost.act("close-document"); });
  await closed;
  assert.ok(!t.windows().includes(w), "the window is gone");
  await t.main.evaluate(id => WaffleNavHost.selectDocument(id), w.tab);
  assert.equal(await t.main.evaluate(() => WaffleNavHost.currentId()), w.tab, "the main window has the document again");
}

module.exports = async function detachedCommands(browser) {
  const t = await twoWindows(browser, {example: "mcp/examples/sensor-interface"});
  try {
    const ids = await documents(t), sheet = await t.detach(ids.second), board = await t.detach(ids.other);
    await handedOver(t, sheet);
    await handedOver(t, board);
    await blocked(t, sheet);
    await records(t, sheet, 4);
    await records(t, board, 4);
    await placing(t, sheet);
    await keeps(t, sheet);
    await keeps(t, board);
    assert.deepEqual([...t.mainErrors, ...sheet.errors, ...board.errors], []);
  } finally { await t.stop(); }
  console.log("detached window commands passed");
};

Object.assign(module.exports, {documents});
if (require.main === module) (async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch({headless: true, channel: "chrome", args: ["--use-mock-keychain"]});
  try { await module.exports(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
