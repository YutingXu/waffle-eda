"use strict";
// What a person can do in a detached window (issue 879), in two real windows of one folder project with two sheets and
// two boards:
//   1. every command about the whole project (keymap.js PROJECT_COMMANDS), and every one that opens a board or a sheet
//      from a window without one, goes to the main window, which comes to the front with the document and the selection
//      it was started on, after the edits made before it, also from a menu row with a function of its own; a command left
//      to the window asks for a board or a sheet only where the main window does with that document in front;
//   2. what stands in the main window's way there is named in both windows, a panel already open there stays, and closing
//      the document there leaves it as it is in its own window;
//   3. every change that belongs to the window's document is taken, and both windows show it; any other is refused;
//   4. nothing placed there takes a designator that another sheet has;
//   5. the window keeps its project; Close document and the host's close review keep what was typed and ask about an
//      open editor, and Close document gives the tab back.
// Run: node tests/project/browser-detached-commands.cjs (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict"), path = require("node:path");
const {twoWindows} = require("../support/browser-two-windows.cjs"), S = require("../support/docs-family-ui.cjs");

// what: names the wait when it fails, with what the window said.
const later = (page, test, arg, what = String(test)) => page.waitForFunction(test, arg, {timeout: 15000})
  .catch(async error => { throw Error(what + "\nsaid: " + JSON.stringify(await page.evaluate(() => window.__said)), {cause: error}); });
// The two windows hold the same document, library and project records, and know the same designators on every document.
async function agree(t, w, what) {
  const show = p => p.evaluate(id => {
    const h = WaffleNavHost, {documents, ...rest} = h.project(), sorted = (_, v) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a < b ? -1 : 1)) : v;
    const refs = Waffle.everyDocument(h.project()).flatMap(d => d.items.filter(i => i.kind === "part").map(i => d.id + " " + i.ref)).sort();
    return JSON.stringify({...rest, refs, units: h.units(), document: documents.find(d => d.id === id)}, sorted);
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

// The app's own lists of commands. over: the main window runs it.
const commandsOf = w => w.page.evaluate(() => [...new Set([...[...document.querySelectorAll(".menu-items [data-action]")].map(b => b.dataset.action), ...WaffleKeymap.commands().map(c => c.action || c.id)])]
  .map(action => ({action, over: WaffleKeymap.handsOver(action, WaffleNavHost.doc().kind), here: WaffleKeymap.wholeProject(action, "here")})));
// 1: each command, as its menu row starts it, and as Quick Search and a key do where it runs itself. The main window's
// own start of it is recorded, not run: a command that runs itself asks the hand-over there too, with what it was given.
async function record(t) {
  await t.main.evaluate(async () => {
    const h = WaffleNavHost, {act, handOver, executeKey} = h, [rules, history] = [await WaffleLazy.need("WaffleRulesEditor"), await WaffleLazy.need("WaffleHistoryEntry")];
    const start = (action, param) => window.__asked.push({action, param, document: h.currentId(), selection: [...h.selection()], label: h.docById(h.currentId())?.items?.some(i => i.text === action)});
    window.__asked = [];
    // (What a menu row's own function names: the subject of the rules, or of the history.)
    window.WaffleRulesEditor = {...rules, rulesFor: subject => { window.__subject = subject.component; }};
    window.WaffleHistoryEntry = {...history, open: ({target}) => { window.__subject = target.item?.ref; start("object-history"); }};
    Object.assign(h, {act: action => { start(action); }, handOver: start, executeKey: (command, param) => start(command.action, param)});
    window.__runAgain = () => { window.WaffleRulesEditor = rules; window.WaffleHistoryEntry = history; Object.assign(h, {act, handOver, executeKey}); };
  });
}
async function handedOver(t, w) {
  const commands = await w.page.evaluate(list => list.filter(c => c.over).flatMap(c =>
    [false, true].filter(own => !own || WaffleKeymap.command(c.action)?.run).map(own => ({...c, own}))), await commandsOf(w));
  assert.ok(commands.length > 60 && commands.filter(c => c.own).length > 8, "the declared commands are in the app's own lists: " + commands.length);
  const start = await t.main.evaluate(() => WaffleNavHost.currentId());
  assert.notEqual(start, w.tab, "the main window shows another document");
  const third = new Set(commands.filter((_, n) => n % 3 === 0).map(c => c.action));
  await record(t);
  for (const {action, own, here} of commands) {
    await t.main.evaluate(async id => { await WaffleNavHost.selectDocument(id); window.__asked.length = 0; }, start);
    t.log.length = 0;
    // Two edits first, the second of which waits for the first: the command waits for both. (Every third command.)
    const [selection, refused] = await w.page.evaluate(({action, own, edited}) => {
      const h = WaffleNavHost, chosen = h.doc().items.find(i => i.kind === "part");
      for (const text of edited ? ["first", action] : []) {
        const label = {id: Waffle.id(), kind: "netlabel", x: 0, y: -50.8, text};
        h.edit(() => h.doc().items.push(label), "Add label", [label]);
      }
      h.select([chosen.id], chosen.id);
      const refused = h.refusal(action);
      if (own) h.executeKey(WaffleKeymap.target(WaffleKeymap.command(action)), {ids: [action]}); else h.act(action);
      return [[chosen.id], refused];
    }, {action, own, edited: here && third.has(action)});
    if (refused) continue;
    await later(t.main, () => window.__asked.length > 0, null, action + " reaches the main window");
    const [asked] = await t.main.evaluate(() => window.__asked);
    assert.deepEqual([asked.action, asked.param], [action, own ? {ids: [action]} : undefined], action + " starts with what it was given");
    assert.ok(t.log.some(row => row.operation === "apply-layout" && row.focused === "main"), action + " brings the main window forward");
    if (here) assert.deepEqual([asked.document, asked.selection], [w.tab, selection], action + " starts on the document and selection it was started on");
    else assert.equal(asked.document, start, action + " leaves the main window's document");
    if (here && third.has(action)) assert.ok(asked.label, action + " runs after the edits made before it");
  }
  // The rows of the document's menus and of an object's, those with a function of their own too.
  await w.page.evaluate(() => WaffleLazy.need("WaffleContextMenu"));
  const rows = (menu, press) => w.page.evaluate(([menu, tab, press]) => {
    const h = WaffleNavHost, part = h.doc().items.find(i => i.kind === "part");
    h.select([part.id], part.id);
    if (menu === "object") WaffleContextMenu.open(h, 100, 100, {});
    else WaffleContextMenu.explorer(h, document.querySelector("[data-" + menu + '="' + tab + '"]'), 100, 100, {});
    const found = [...document.querySelectorAll(".nav-menu [data-menu-action]:not([data-borrowed]):not(:disabled)")].filter(b => WaffleKeymap.handsOver(b.dataset.menuAction, h.doc().kind));
    if (press == null) WaffleContextMenu.close(); else found[press].click();
    return found.map(b => b.dataset.menuAction);
  }, [menu, w.tab, press]);
  const compared = [];
  for (const menu of ["doc", "tab", "object"]) for (const [n, action] of (await rows(menu)).entries()) {
    await t.main.evaluate(async id => { await WaffleNavHost.selectDocument(id); window.__asked.length = 0; window.__subject = ""; }, start);
    await rows(menu, n);
    await later(t.main, () => window.__asked.length > 0, null, action + " of the " + menu + " menu reaches the main window");
    const asked = await t.main.evaluate(() => window.__asked[0]);
    assert.deepEqual([asked.action, asked.document], [action, await w.page.evaluate(a => WaffleKeymap.wholeProject(a, "here"), action) ? w.tab : start]);
    if (menu === "object" && /^(?:rules|object-history)$/.test(action)) assert.equal(await t.main.evaluate(() => window.__subject), await w.page.evaluate(() => WaffleNavHost.doc().items.find(i => i.kind === "part").ref), action + " is about the object of the menu");
    compared.push(menu + " " + action);
  }
  for (const row of ["doc diff-compare-with", "tab diff-compare-with", "object object-history"]) assert.ok(compared.includes(row), row + ": " + compared);
  await t.main.evaluate(id => { window.__runAgain(); return WaffleNavHost.selectDocument(id); }, start);
  // The catalogue's commands run there.
  await t.said(t.main);
  await w.page.evaluate(() => WaffleNavHost.executeKey(WaffleKeymap.target(WaffleKeymap.command("butter.slides.export-pdf"))));
  await later(t.main, () => window.__said.includes("Choose at least one slide to export."));
  // An installed extension's command runs where it was started, also under the name of one of the app's, which still runs there.
  for (const page of [t.main, w.page]) await page.evaluate(() => {
    window.__installed = []; window.__named = WaffleKeymap.registerCommand({id: "variants", title: "Installed", keysFrom: "extension", run: () => { window.__installed.push("variants"); }});
  });
  assert.equal(await w.page.evaluate(() => { WaffleNavHost.executeKey(WaffleKeymap.target(WaffleKeymap.command("variants"))); return window.__installed.length; }), 1);
  await w.page.evaluate(() => WaffleNavHost.act("variants"));
  await later(t.main, () => document.querySelector("dialog[open]"));
  await t.main.keyboard.press("Escape");
  await later(t.main, () => !document.querySelector("dialog[open]"));
  assert.deepEqual(await t.main.evaluate(() => window.__installed), []);
  for (const page of [t.main, w.page]) await page.evaluate(() => window.__named.dispose());
  await agree(t, w, "after the commands");
}

// 1: a panel's own control starts its command there too, with what is chosen in the panel.
async function chosenThere(t, w) {
  await t.main.evaluate(() => { WaffleNavHost.act("add-drawing"); });
  await t.main.getByRole("dialog", {name: "Add drawing", exact: true}).getByRole("button", {name: "Add", exact: true}).click();
  const drawing = await t.detach(await (await t.main.waitForFunction(() => WaffleNavHost.project().documents.find(d => d.kind === "drawing")?.id)).jsonValue());
  const ids = await w.page.evaluate(async () => {
    const h = WaffleNavHost, B = await WaffleLazy.need("WaffleButterEditor"), views = [], slides = [];
    for (const name of ["One", "Two", "Three"]) {
      const {view} = (await B.apply("butter.savedViews.capture", {name})).result;
      views.push(view.id);
      slides.push((await B.apply("butter.slides.add", {name, source: {kind: "savedView", savedViewId: view.id}})).result.slide.id);
    }
    await (await WaffleLazy.need("WaffleViewsPanel")).open("views");
    return {views, slides};
  });
  const panel = w.page.locator(".panel-views"), view = id => panel.locator('.ui-row[data-id="' + id + '"]');
  await view(ids.views[1]).click();
  await view(ids.views[2]).click({modifiers: ["ControlOrMeta"]});
  await record(t);
  for (const [action, param, press] of [
    ["butter.savedViews.export-pdf", {ids: ids.views.slice(1)}, () => panel.getByRole("button", {name: "Export PDF…"}).click()],
    ["butter.slides.present", ids.slides[2], async () => {
      await panel.getByRole("tab", {name: "Slides"}).click();
      await panel.locator('.ui-thumb[data-id="' + ids.slides[2] + '"]').click({button: "right"});
      await w.page.getByRole("menuitem", {name: /^Present from here/}).click();
    }],
    ["pptx.exportSlides", undefined, async () => {
      await panel.getByRole("button", {name: "Export", exact: true}).click();
      await w.page.getByRole("menuitem", {name: "Export PowerPoint (.pptx)…"}).click();
    }],
    ["pptx.exportSlides", undefined, () => w.page.evaluate(() => [...document.querySelectorAll('.menubar .ext-menuitem')].find(b => b.textContent.startsWith("Slides (PowerPoint)")).click())],
    ["drawing-templates", undefined, async () => {
      await drawing.page.locator('.menubar [data-menu="place"] > summary').click();
      await drawing.page.getByRole("menuitem", {name: "Sheet templates…", exact: true}).click();
    }]
  ]) {
    await t.main.evaluate(() => { window.__asked.length = 0; });
    await press();
    await later(t.main, () => window.__asked.length > 0, null, action + " reaches the main window from its panel");
    assert.deepEqual(await t.main.evaluate(() => window.__asked.map(({action, param}) => [action, param])), [[action, param]]);
  }
  await t.main.evaluate(() => window.__runAgain());
  // The main window starts at the slide that was chosen, before its own panel has listed any.
  await w.page.evaluate(id => WaffleNavHost.executeKey(WaffleKeymap.target(WaffleKeymap.command("butter.slides.present")), id), ids.slides[2]);
  await later(t.main, () => document.querySelector(".docs-stage-bar .ui-pager-position")?.textContent === "3 of 3", null, "the main window presents the chosen slide");
  await t.main.keyboard.press("Escape");
  await w.page.evaluate(() => WaffleViewsPanel.close());
}

// 1: what a window runs itself: a board or a sheet is asked for, also by a dialog's Place, only where the main window asks.
async function othersKnown(t, w) {
  // (No board offers sch-calculation. The symbol and footprint editors save here, and their Place says where it can.)
  const commands = (await commandsOf(w)).filter(c => !c.over && !/^(?:close-|quit|save|butter\.|waffle-|layout-|sch-calculation$|(?:symbol|footprint)-editor$)/.test(c.action)).map(c => c.action);
  const asks = (page, action) => page.evaluate(async action => {
    const h = WaffleNavHost;
    if (h.refusal(action)) return;
    // (Its code first: another message can take the place of "Loading…", and its own would then be the next command's.)
    const code = await WaffleLazy.forAction(action, h.doc().kind);
    if (code) await WaffleLazy.need(code);
    window.__said.length = 0; h.act(action);
    await new Promise(resolve => setTimeout(resolve, 40));
    while (/^Loading/.test(document.querySelector("#status").textContent)) await new Promise(resolve => setTimeout(resolve, 40));
    for (const d of document.querySelectorAll("dialog[open]")) {
      window.__said.push(d.innerText);
      const place = [...d.querySelectorAll("button:enabled")].find(b => /\bplace\b/i.test(b.textContent));
      if (place) { place.click(); await new Promise(resolve => setTimeout(resolve, 40)); }
      d.close();
    }
    h.setTool("select");
    return window.__said.splice(0).find(text => /(?:open|add) a (?:board|pcb|schematic)|(?:project has|there is) no(?:ne)? .*(?:board|pcb|schematic)|project has none|in the main window/i.test(text));
  }, action);
  const front = await t.main.evaluate(() => WaffleNavHost.currentId());
  await t.main.evaluate(id => WaffleNavHost.selectDocument(id), w.tab);
  for (const action of commands) {
    const said = await asks(w.page, action);
    if (said) assert.equal(said, await asks(t.main, action), action + ": the project has two boards and two sheets");
  }
  await t.main.evaluate(id => WaffleNavHost.selectDocument(id), front);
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
  // The Start page is not in the way, and a panel that is open stays when it is asked for again.
  await t.main.evaluate(() => WafflePrefs.openStartPage());
  const panels = await w.page.evaluate(() => [...document.querySelectorAll(".menu-items [data-checkable]")].map(b => b.dataset.action).filter(a => WaffleKeymap.wholeProject(a, "main")));
  assert.ok(panels.length);
  for (const action of panels) for (const time of ["first", "second"]) {
    t.log.length = 0;
    await w.page.evaluate(action => WaffleNavHost.act(action), action);
    assert.ok(await t.ran(action), action + " runs in the main window, the " + time + " time");
    await later(t.main, action => !WaffleStartPage.isOpen() && document.querySelector('[data-action="' + action + '"][data-checkable]').dataset.checked === "true", action, action + " shows its panel, the " + time + " time");
  }
  await t.main.evaluate(panels => { for (const action of panels) WaffleNavHost.act(action); }, panels);
}
// 2: a command brought the document to the main window, where it has a tab for as long as it is in front.
async function closedThere(t, w, own) {
  // (The commands before left it in front there already.)
  await t.main.evaluate(id => WaffleNavHost.selectDocument(id), own);
  t.log.length = 0;
  await w.page.evaluate(() => { const h = WaffleNavHost, label = {id: Waffle.id(), kind: "netlabel", x: 0, y: -25.4, text: "UNSAVED"}; h.edit(() => h.doc().items.push(label), "Add label", [label]); h.act("sheet-overview"); });
  await later(t.main, id => WaffleNavHost.currentId() === id && WaffleDocTabs.modified(id) && WaffleNavHost.doc().items.some(i => i.text === "UNSAVED"), w.tab, "the main window shows the changed document");
  // (The edit alone can show the change there. The command, which comes after it, shows the document again.)
  assert.ok(await t.ran("sheet-overview"), "the command runs in the main window");
  await t.main.evaluate(() => { WaffleNavHost.act("close-document"); });
  await later(t.main, id => WaffleNavHost.currentId() !== id && !document.querySelector('#document-tabs [data-tab="' + id + '"]:not([hidden])'), w.tab, "the main window shows another document, without that tab and without a question");
  assert.ok(t.windows().includes(w));
  await agree(t, w, "after its tab closed in the main window");
  assert.ok(await w.page.evaluate(() => WaffleNavHost.doc().items.some(i => i.text === "UNSAVED")), "its window keeps the changes");
  await t.main.evaluate(id => WaffleNavHost.selectDocument(id), own);
}

// 3: the project's records of the work on a document are the window's to change, on a sheet and on a board. The project's
// other fields and documents are not, and the refusal takes the change back.
const RECORDS = {review: {version: 1, threads: []}, signals: {version: 1}, insights: {seen: "x"}, simulation: {version: 1}, numericExpressions: {version: 1, entries: []},
  ruleSets: {version: 1, sets: []}, componentFamilies: [], blobs: {}, savedViews: [], slides: [], savedQueries: [], links: {}, linkAnchors: {}, datasheets: [], datasheetAnnotations: []};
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
  // What the sheet reads of its child is what the main window reads: the sheet's name and ports.
  await t.main.evaluate(id => { const h = WaffleNavHost, p = h.project(), symbol = p.documents.find(d => d.id === id).items.find(i => i.kind === "sheetsymbol"), doc = p.documents.find(d => d.id === symbol.sheet), port = WaffleSchObjects.make("port", [0, 0], {text: "SENSE", io: "input"}); h.edit(() => doc.items.push(port), "Add port", [{doc, items: [port]}]); }, w.tab);
  await later(w.page, () => { const h = WaffleNavHost, child = Waffle.childSheet(h.project(), h.doc(), h.doc().items.find(i => i.kind === "sheetsymbol")); return child?.name && WaffleSchObjects.portsOf(child).some(p => p.name === "SENSE" && p.io === "input"); }, null, "the child sheet's name and ports");
  // An edit that takes a designator of another sheet is refused as a whole.
  const taken = await t.main.evaluate(() => WaffleNavHost.doc().items.find(i => i.kind === "part").ref), parts = await w.page.evaluate(() => WaffleNavHost.doc().items.length);
  await w.page.evaluate(ref => { const h = WaffleNavHost, part = {...Waffle.clone(h.doc().items.find(i => i.kind === "part")), id: Waffle.id(), ref}; h.edit(() => h.doc().items.push(part), "Place", [part]); }, taken);
  await later(w.page, taken => window.__said.some(text => text.includes(taken)), taken);
  assert.equal(await w.page.evaluate(() => WaffleNavHost.doc().items.length), parts, "the refused part is taken back");
  assert.deepEqual(await repeated(t.main), []);
  // Two sheets can hold one designator already, as an import leaves them: such a part still takes every other change.
  const twin = await t.main.evaluate(id => { const h = WaffleNavHost, d = h.project().documents.find(d => d.id === id), part = {...Waffle.clone(h.doc().items.find(i => i.kind === "part")), id: Waffle.id()}; delete part.link; h.edit(() => d.items.push(part), "Import", [{doc: d, items: [part]}]); return part.id; }, w.tab);
  await later(w.page, id => WaffleNavHost.doc().items.some(i => i.id === id), twin);
  // (Two at once: the second is sent for the design the first one leaves. Then one by itself.)
  for (const first of [true, false]) {
    const def = await w.page.evaluate(([id, first]) => {
      const h = WaffleNavHost, part = h.doc().items.find(i => i.id === id), def = h.project().library.find(d => d.id !== part.def).id;
      if (first) h.edit(() => { h.doc().items.find(i => i.id === id).value = "twin"; }, "Edit value", [part]);
      h.edit(() => { h.doc().items.find(i => i.id === id).def = def; }, "Replace", [part]);
      return def;
    }, [twin, first]);
    await later(t.main, ([id, twin, def]) => WaffleNavHost.project().documents.find(d => d.id === id).items.find(i => i.id === twin).def === def, [w.tab, twin, def], "a part whose designator another sheet has takes a new definition");
    await agree(t, w, "after a part whose designator another sheet has changed");
  }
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
}

// An editor open in a detached board, with changes, when the host closes the window (native/bridge.js) or the person does.
async function reviewed(t, w) {
  await w.page.evaluate(() => { window.__host = WaffleHost; window.webkit = {messageHandlers: {atriumHost: {postMessage() {}}}}; });
  await w.page.addScriptTag({path: path.resolve(__dirname, "../../native/bridge.js")});
  // (An edit takes its time on the way: a window that closed before its answer would lose it.)
  await w.page.evaluate(() => {
    const send = window.__host.workspaceWindow;
    window.WaffleHost = window.__host;
    WaffleHost.workspaceWindow = async request => { if (request.value?.kind === "edit") await new Promise(resolve => setTimeout(resolve, 500)); return send(request); };
  });
  const rules = () => t.main.evaluate(() => JSON.stringify(WaffleNavHost.project().rules));
  const close = async (how, name) => {
    if (!await w.page.evaluate(() => WaffleLeaveProject.unsaved(WaffleNavHost, {reason: "close", settled: true}))) {
      await w.page.evaluate(() => WaffleNavHost.act("rules"));
      await w.page.locator(".rules-editor input[type=checkbox]:not([disabled])").first().click();
    }
    await w.page.evaluate(how);
    const prompt = w.page.locator("dialog.doc-tabs-dialog[open]");
    assert.match(await prompt.innerText(), /Save changes to “Rules and constraints” before closing/);
    await prompt.getByRole("button", {name, exact: true}).click();
    await prompt.waitFor({state: "detached"});
    return w.page.evaluate(() => window.__closing);
  };
  const review = () => { window.__closing = __waffleReviewClose("", false); }, command = () => { window.__closing = WaffleDocTabs.run(WaffleNavHost, "close", {}); };
  const held = await rules();
  for (const how of [review, command]) assert.equal(await close(how, "Cancel"), false, "Cancel keeps the window");
  assert.equal(await close(review, "Save"), true, "Save lets it close");
  assert.notEqual(await rules(), held, "the main window has the saved rules before the window closes");
}
// Close document: the value typed and not entered yet goes with it, and the tab goes back.
async function closes(t, w) {
  const part = await w.page.evaluate(() => { const h = WaffleNavHost, part = h.doc().items.find(i => i.kind === "part"); h.select([part.id], part.id); h.act("tool-properties"); return part.id; });
  await w.page.locator("#inspector").getByLabel(/^(Comment|Value)/).first().fill("99k");
  const closed = w.page.waitForEvent("close");
  await w.page.evaluate(() => { WaffleNavHost.act("close-document"); });
  await closed;
  assert.ok(!t.windows().includes(w), "the window is gone");
  assert.equal(await t.main.evaluate(([id, part]) => WaffleNavHost.project().documents.find(d => d.id === id).items.find(i => i.id === part).value, [w.tab, part]), "99k", "the main window has the value typed before the window closed");
  await t.main.evaluate(id => WaffleNavHost.selectDocument(id), w.tab);
  assert.equal(await t.main.evaluate(() => WaffleNavHost.currentId()), w.tab, "the main window has the document again");
}

module.exports = async function detachedCommands(browser) {
  const t = await twoWindows(browser, {example: "mcp/examples/sensor-interface"});
  try {
    const ids = await documents(t), sheet = await t.detach(ids.second), board = await t.detach(ids.other);
    for (const page of [t.main, sheet.page, board.page]) await S.enable(page, await page.evaluate(() => Object.keys(WaffleButterCatalog)));
    await handedOver(t, sheet);
    await handedOver(t, board);
    await blocked(t, sheet);
    await closedThere(t, sheet, ids.sheet);
    await records(t, sheet, 4);
    await records(t, board, 4);
    await placing(t, sheet);
    await chosenThere(t, sheet);
    await reviewed(t, board);
    for (const w of [sheet, board]) { await keeps(t, w); await closes(t, w); }
    // (Every command leaves its panels and overlays there.)
    const last = [await t.detach(ids.second), await t.detach(ids.other)];
    for (const w of last) await othersKnown(t, w);
    assert.deepEqual([...t.mainErrors, ...[sheet, board, ...last].flatMap(w => w.errors)], []);
  } finally { await t.stop(); }
  console.log("detached window commands passed");
};

Object.assign(module.exports, {documents});
if (require.main === module) (async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch({headless: true, channel: "chrome", args: ["--use-mock-keychain"]});
  try { await module.exports(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
