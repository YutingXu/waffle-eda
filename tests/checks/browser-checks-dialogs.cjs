"use strict";
// The checks dialogs through the real app (one builder, one language): what each one's actions do to the design and
// what Enter, Escape and the first focus do.
//   - Suggested fixes: the rows preview, Enter or a click applies the chosen fix as one edit, Escape applies nothing.
//   - A violation explained: Fix… stands beside Close when the violation has a fix, and opens it.
//   - Waive violation and DRC waivers: Waive stores the note, Cancel nothing; Apply to takes every problem of the rule at
//     one part; a row's Remove removes that waiver and keeps the dialog open; Enter on a row removes nothing.
//   - Testpoint manager: Enter in the filter assigns nothing; Auto-assign assigns; Close closes.
//   - Remove all and Clear all need confirmation on the same board and record one undoable edit.
//   - Design rule sets: + names a set in place (Escape drops it, Enter creates it); Enter in the filter keeps the dialog.
//   - Project options: Save stores a changed check, Cancel drops it; Restore defaults is off while nothing is overridden.
//   - Rules and constraints: Apply stores and stays open, Save stores and closes, the tab's × asks when there are
//     unsaved changes and Don't save drops them.
// Run: node tests/checks/browser-checks-dialogs.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

async function openDemo(browser) {
  const page = await browser.newPage({viewport: {width: 1280, height: 800}});
  page.setDefaultTimeout(9000);
  page.errors = [];
  page.on("pageerror", e => page.errors.push(e.message));
  await page.goto(pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href);
  await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
  await page.waitForFunction(() => globalThis.WaffleNavHost?.doc().kind === "pcb");
  await page.evaluate(() => WaffleLazy.need("WaffleUIKit"));
  return page;
}
// A 0.025 mm track on the demo board and its Width violation (window.__v).
const narrowTrack = page => page.evaluate(async () => {
  const [rules] = await WaffleLazy.need(["WaffleRules", "WaffleDRCFixesUI", "WaffleDRCMarkers", "WaffleDRCWaivers", "WaffleDRCView"]), h = WaffleNavHost;
  const doc = h.doc(), id = "qa-width";
  h.edit(() => doc.items.push({id, kind: "track", layer: "Top", net: "QA WIDTH", width: .025, points: [[4, 2], [8, 2]]}), "Add narrow test trace");
  const result = rules.drc(doc, h.defs(), rules.effective(doc, h.project()), {types: ["width"], limit: 100});
  window.__v = result.violations.find(v => v.id === id || v.otherId === id);
  if (!window.__v) throw Error("No width violation on the narrow track");
});
const width = page => page.evaluate(() => WaffleNavHost.doc().items.find(i => i.id === "qa-width").width);
const waivers = page => page.evaluate(() => (WaffleNavHost.doc().drcWaivers || []).map(w => w.note));
const focused = (page, locator) => locator.evaluate(n => n === n.ownerDocument.activeElement);

// The key walks a reviewer runs: from the opening focus, up to four Tab or Shift+Tab, then Enter or Space. None may
// remove or clear more than `most` of what measure() counts (main's single-row action); each walk is undone.
async function walks(page, open, measure, most, name, {forward = 4, back: backward = 4} = {}) {
  for (const back of [false, true]) for (let n = back ? 1 : 0; n <= (back ? backward : forward); n++) for (const key of ["Enter", "Space"]) {
    await page.waitForFunction(() => !document.querySelector("dialog.shell-dialog, .drc-fix-pop, .cm-tool"));
    await open();
    const before = await measure();
    for (let i = 0; i < n; i++) await page.keyboard.press(back ? "Shift+Tab" : "Tab");
    await page.keyboard.press(key);
    await page.waitForTimeout(120);
    // What the walk left once its dialog is gone (a name being typed in place commits as the dialog closes).
    await page.evaluate(() => { for (const d of document.querySelectorAll("dialog[open]")) d.close(); document.querySelector(".drc-fix-pop .ui-close")?.click(); document.querySelector(".cm-tool")?.close(); });
    await page.waitForFunction(() => !document.querySelector("dialog.shell-dialog, .drc-fix-pop, .cm-tool"));
    const after = await measure();
    assert.ok(before - after <= most, name + ": " + (back ? "Shift+Tab" : "Tab") + "×" + n + " " + key + " took " + before + " to " + after);
    if (after !== before) await page.evaluate(() => WaffleNavHost.act("undo"));
    assert.equal(await measure(), before, name + ": the walk was undone");
  }
}

// Another window's refresh: the project as new objects, its board with another name and its pours filled again, and
// changed by change(board).
const refresh = async (page, change = () => {}) => assert.ok(await page.evaluate(change => {
  const h = WaffleNavHost, next = structuredClone(h.project()), board = next.documents.find(d => d.id === h.currentId());
  board.name += " 2"; (board.pcbDrawing ||= {}).pourSignatures = {refilled: "5:0"};
  eval(change)(board);
  return h.replaceProject(next, {force: true, dirty: false, workspaceMirror: true, document: h.currentId()});
}, String(change)));

// change(board) edits what the confirmation is about; restore(board) puts it back.
async function confirmBulk(page, owner, label, title, read, {change, restore, reopen}) {
  const action = owner.getByRole("button", {name: label, exact: true});
  const ask = page.getByRole("dialog", {name: title, exact: true});
  const accept = async () => {
    await ask.getByRole("button", {name: label, exact: true}).click();
    await ask.waitFor({state: "detached"});
  };
  const steps = () => page.evaluate(() => WaffleNavHost.undoSteps().history.length);
  const before = await read(), initial = await steps();
  await action.click();
  const cancel = ask.getByRole("button", {name: "Cancel"});
  assert.ok(await focused(page, ask.getByRole("button", {name: label, exact: true})), "the primary has the opening focus: Undo brings the edit back");
  await cancel.click();
  await ask.waitFor({state: "detached"});
  assert.deepEqual(await read(), before, label + " leaves the board unchanged on Cancel");
  assert.equal(await steps(), initial);

  // After a refresh during confirmation the edit lands on the new objects. What is no longer as it was reviewed is left
  // alone.
  for (const changed of [false, true]) {
    await action.click();
    await ask.waitFor();
    await refresh(page, changed ? change : undefined);
    await accept();
    assert.equal(await steps(), changed ? initial : initial + 1, label + (changed ? " leaves a changed board alone" : " edits the refreshed board"));
    if (changed) await refresh(page, restore);
    else { assert.notDeepEqual(await read(), before); await page.evaluate(() => WaffleNavHost.act("undo")); }
    assert.deepEqual(await read(), before);
    if (reopen) { await owner.waitFor({state: "detached"}); await reopen(); }
    else assert.ok(await owner.isVisible(), "the manager follows the refresh");
  }

  await action.click();
  await accept();
  assert.equal(await steps(), initial + 1, label + " records one edit");
  return before;
}

async function fixes(browser) {
  const page = await openDemo(browser);
  try {
    await narrowTrack(page);
    // A delayed fix click from the old inspector cannot target a copy with the same object IDs.
    await page.evaluate(async () => {
      const h = WaffleNavHost, panel = WaffleDRCFixesUI.panel(h, window.__v);
      await h.replaceProject(Waffle.clone(h.project()), {force:true, dirty:false});
      panel.querySelector(".drc-fix-button").click();
    });
    assert.equal(await width(page), .025, "a stale inspector preview cannot repair a replacement board");
    const pop = page.getByRole("dialog", {name: "Suggested fixes"});
    const offer = () => page.evaluate(() => WaffleDRCFixesUI.offer(WaffleNavHost, window.__v, {x: 400, y: 300}));
    // Escape closes the popover and applies nothing.
    await offer();
    await pop.waitFor();
    assert.equal(await pop.locator(".ui-popover-head .ui-section-title").textContent(), "Width", "the rule is named once");
    assert.match(await pop.locator(".ui-status-line[data-tone=danger]").textContent(), /0\.025 mm/, "the measurement, a space before its unit");
    const first = pop.locator(".ui-row").first();
    assert.ok(await focused(page, first), "focus starts on the first fix");
    assert.equal(await first.getAttribute("aria-selected"), "true", "the previewed fix is the selected row");
    assert.match(await first.locator(".ui-row-meta").textContent(), /Clears|Adds \d+|Still fails/);
    await page.keyboard.press("Escape");
    await pop.waitFor({state: "detached"});
    assert.equal(await width(page), .025, "Escape applies nothing");
    // Enter on the focused row applies that fix as one edit.
    await offer();
    await pop.locator(".ui-row").first().waitFor();
    await page.keyboard.press("Enter");
    await pop.waitFor({state: "detached"});
    assert.ok(await width(page) > .025, "Enter applies the chosen fix");
    await page.evaluate(() => WaffleNavHost.act("undo"));
    // Tab stays in the popover; no key walk applies more than one fix.
    await offer();
    await pop.locator(".ui-row").first().waitFor();
    for (let i = 0; i < 3; i++) { await page.keyboard.press("Tab"); assert.ok(await page.evaluate(() => !!document.activeElement.closest(".drc-fix-pop")), "Tab keeps the focus in the popover"); }
    await page.keyboard.press("Escape");
    const narrow = () => page.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "track" && i.width < .1).length);
    await walks(page, async () => { await offer(); await pop.locator(".ui-row").first().waitFor(); }, narrow, 1, "Suggested fixes");
    // The explanation offers what can be done from it, and only that.
    const explain = async type => {
      await page.evaluate(type => {
        const h = WaffleNavHost, id = h.currentId(), v = type ? {...window.__v, type} : window.__v, view = window.__view ||= WaffleDRCView;
        globalThis.WaffleDRCView = {...view, violations: () => [v]};
        return WaffleLazy.need("WaffleContextMenu").then(() => h.act("drc-explain"));
      }, type);
      const dialog = page.locator("dialog.shell-dialog[open]");
      await dialog.waitFor();
      return {dialog, buttons: await dialog.locator(".ui-dialog-actions button").allTextContents()};
    };
    const plain = await explain("holeToHole");
    assert.deepEqual(plain.buttons, ["Design rules…", "Close"], "no Fix… for a violation without one");
    await page.keyboard.press("Escape");
    const {dialog: fixable, buttons} = await explain();
    assert.deepEqual(buttons, ["Design rules…", "Close", "Fix…"]);
    await fixable.getByRole("button", {name: "Fix…", exact: true}).click();
    await pop.waitFor();
    await page.keyboard.press("Escape");
    await page.evaluate(() => { globalThis.WaffleDRCView = window.__view; });
    assert.deepEqual(page.errors, []);
    console.log("PASS suggested fixes: one title, the measurement, rows with verdicts, Escape and Enter");
  } finally { await page.close(); }
}

async function waiving(browser) {
  const page = await openDemo(browser);
  try {
    await narrowTrack(page);
    assert.equal(await page.evaluate(async () => {
      const h = WaffleNavHost, old = h.doc(), pending = WaffleDRCWaivers.waiveDialog(h, window.__v);
      h.edit(() => {old.items.find(i => i.id === "qa-width").width = .026;}, "Change the violation");
      return !!await pending;
    }), false, "a changed violation cannot open a waiver dialog from a stale measurement");
    await page.evaluate(() => WaffleNavHost.act("undo"));
    const waive = page.getByRole("dialog", {name: "Waive violation"});
    const open = async () => { await page.evaluate(() => { WaffleDRCWaivers.waiveDialog(WaffleNavHost, window.__v); }); await waive.waitFor(); };
    await open();
    const note = waive.getByRole("textbox", {name: "Note"});
    assert.ok(await focused(page, note), "focus starts on the note");
    assert.equal(await note.getAttribute("placeholder"), "Optional");
    await note.fill("checked with the fab");
    await waive.getByRole("button", {name: "Cancel", exact: true}).click();
    await waive.waitFor({state: "detached"});
    assert.deepEqual(await waivers(page), [], "Cancel stores nothing");
    await open();
    await waive.getByRole("textbox", {name: "Note"}).fill("checked with the fab");
    // The waiver holds what was measured: another width refuses it and says so, a refilled pour does not.
    await refresh(page, board => { board.items.find(i => i.id === "qa-width").width = .026; });
    await waive.getByRole("button", {name: "Waive", exact: true}).click();
    await waive.getByText("The board changed. Run the design rule check again.").waitFor();
    assert.deepEqual(await waivers(page), []);
    await refresh(page, board => { board.items.find(i => i.id === "qa-width").width = .025; });
    await waive.getByRole("button", {name: "Waive", exact: true}).click();
    await waive.waitFor({state: "detached"});
    assert.deepEqual(await waivers(page), ["checked with the fab"], "Waive stores the waiver with its note");

    // One rule broken at several pads of a part: Apply to waives this problem, or all of them, as one edit.
    const ref = await page.evaluate(async () => {
      const h = WaffleNavHost, doc = h.doc(), defs = h.defs(), pads = p => (Waffle.placedFootprint(defs, p, doc)?.pads || []).slice(0, 2);
      const part = doc.items.find(i => i.kind === "part" && pads(i).length === 2);
      h.edit(() => doc.items.push({id: "qa-over", kind: "track", layer: part.layer || "Top", net: "QA OVER", width: .2, points: pads(part).map(q => WafflePCBAppearance.padCenter(q, part))}), "A track over two pads");
      window.__at = () => WaffleDRCView.violations(doc.id).filter(v => v.type === "clearance" && [v.id, v.otherId].includes("qa-over") && [v.id, v.otherId].includes(part.id));
      return part.ref;
    });
    await page.waitForFunction(() => window.__at().length > 1);
    const several = await page.evaluate(() => { const list = window.__at(); WaffleDRCWaivers.waiveDialog(WaffleNavHost, list[0], null, WaffleDRCView.violations(WaffleNavHost.doc().id)); return list.length; });
    await waive.waitFor();
    assert.ok(await focused(page, waive.getByRole("textbox", {name: "Note"})), "focus still starts on the note");
    const apply = waive.getByRole("combobox", {name: "Apply to"});
    const choices = await apply.locator("option").allTextContents(), every = choices.find(c => c.endsWith(" at " + ref));
    assert.equal(choices[0], "This problem only"); assert.ok(+/\d+/.exec(every)[0] >= several, every);
    await apply.selectOption({label: every});
    await waive.getByRole("textbox", {name: "Note"}).fill("on purpose");
    await waive.getByRole("button", {name: "Waive", exact: true}).click();
    await waive.waitFor({state: "detached"});
    assert.equal((await waivers(page)).filter(n => n === "on purpose").length, +/\d+/.exec(every)[0], "each problem has a waiver of its own");
    await page.waitForFunction(() => !window.__at().length);
    await page.evaluate(() => { WaffleNavHost.act("undo"); });
    assert.deepEqual(await waivers(page), ["checked with the fab"], "one undo removes them all");
    await page.evaluate(() => { WaffleNavHost.act("undo"); });

    // DRC waivers: focus starts on the first row's Remove (named for its waiver), as on main; a row's Remove removes that
    // waiver and keeps the dialog open; Remove all, in the footer, removes every one.
    const list = page.getByRole("dialog", {name: "DRC waivers"});
    const manage = async () => { await page.evaluate(() => { WaffleDRCWaivers.manage(WaffleNavHost); }); await list.waitFor(); };
    await manage();
    const remove = list.getByRole("button", {name: /^Remove waiver for Width · /});
    assert.ok(await focused(page, remove), "focus starts on the first waiver's Remove");
    assert.equal(await remove.textContent(), "Remove", "the caption stays short");
    assert.match(await list.locator(".ui-dialog-status").textContent(), /^1 waiver/);
    await remove.click();
    assert.deepEqual(await waivers(page), [], "a row's Remove removes its waiver");
    await list.getByText("No violations are waived on this board").waitFor();
    assert.ok(await list.isVisible(), "the dialog stays open");
    await page.keyboard.press("Escape");
    await list.waitFor({state: "detached"});
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await manage();
    await confirmBulk(page, list, "Remove all", "Remove all DRC waivers?", () => waivers(page), {reopen: manage,
      change: board => { board.items.find(i => i.id === "qa-width").width = .026; }, restore: board => { board.items.find(i => i.id === "qa-width").width = .025; }});
    await list.waitFor({state: "detached"});
    assert.deepEqual(await waivers(page), [], "Remove all removes every waiver");
    await page.evaluate(() => WaffleNavHost.act("undo"));
    // Key walks from the opening focus (up to four Tab or Shift+Tab, then Enter or Space): with three waivers, no walk
    // removes more than one (main: a row's Remove at most), and the note wraps instead of being cut.
    await page.evaluate(() => {
      const h = WaffleNavHost, doc = h.doc(), R = WaffleRules;
      h.edit(() => doc.items.push({id: "qa-w2", kind: "track", layer: "Top", net: "QA W2", width: .02, points: [[4, 4], [8, 4]]},
        {id: "qa-w3", kind: "track", layer: "Top", net: "QA W3", width: .021, points: [[4, 6], [8, 6]]}), "two more narrow tracks");
      const r = R.drc(doc, h.defs(), R.effective(doc, h.project()), {types: ["width"], limit: 100});
      for (const id of ["qa-w2", "qa-w3"]) h.edit(() => WaffleDRCWaivers.add(doc, r.violations.find(v => v.id === id), {note: "A long note that says why this narrow track is acceptable on this board, written by the reviewer who checked it with the fab " + id}), undefined, WaffleDRCWaivers.touched(doc));
    });
    const three = (await waivers(page)).length;
    assert.equal(three, 3);
    // The tab order is main's: each row's Remove, then Remove all, then Close (Shift+Tab from the first row: Close).
    await manage();
    const stops = [];
    for (let i = 0; i < 5; i++) { stops.push(await page.evaluate(() => document.activeElement.getAttribute("aria-label") || document.activeElement.textContent)); await page.keyboard.press("Tab"); }
    assert.deepEqual(stops.map(t => t.replace(/ · .*/, "")), ["Remove waiver for Width", "Remove waiver for Width", "Remove waiver for Width", "Remove all", "Close"], "main's tab order");
    await page.keyboard.press("Escape");
    await walks(page, manage, async () => (await waivers(page)).length, 1, "DRC waivers", {forward: 2, back: 1});
    await manage();
    const longNote = list.locator(".ui-row-detail").filter({hasText: "qa-w2"});
    assert.ok(await longNote.evaluate(n => getComputedStyle(n).whiteSpace !== "nowrap" && n.scrollWidth <= n.clientWidth + 1), "a long note wraps, read in full");
    const removeAll = list.getByRole("button", {name: "Remove all", exact: true});
    const confirm = page.getByRole("dialog", {name: "Remove all DRC waivers?"}).getByRole("button", {name: "Remove all"});
    // The same board can change while the confirmation is open.
    await removeAll.click();
    await confirm.waitFor();
    await page.evaluate(() => {
      const h = WaffleNavHost, doc = h.doc();
      h.edit(() => {doc.items.find(i => i.id === "qa-width").width = .027;}, "Change a waived track");
    });
    await confirm.click();
    await list.waitFor({state: "detached"});
    assert.equal((await waivers(page)).length, three, "an outdated confirmation cannot remove waivers");
    // An edit refused by the released revision must leave the rows and the refusal in view. A release keeps the draft's ID.
    const revision = status => page.evaluate(async status => {
      await WaffleLazy.need("WaffleRevisions");
      WaffleNavHost.project().revision = {id: "qa-rev-a", letter: "A", status};
    }, status);
    await revision("draft");
    await manage();
    await revision("released");
    await removeAll.click();
    await confirm.click();
    assert.match(await list.locator(".ui-dialog-status").textContent(), /read-only/);
    assert.equal((await waivers(page)).length, three);
    await page.keyboard.press("Escape");
    assert.deepEqual(page.errors, []);
    console.log("PASS waivers: Waive and Cancel, Remove, Remove all, key walks, a long note wraps");
  } finally { await page.close(); }
}

async function inspector(browser) {
  const page = await openDemo(browser);
  try {
    const result = await page.evaluate(async () => {
      const h = WaffleNavHost, lazy = WaffleLazy;
      const [inspector, ...parts] = await lazy.need(["WaffleDRCInspector", "WaffleUIKit", "WaffleDRCWaivers", "WaffleWaivers"]);
      const sheet = h.project().documents.find(d => d.kind === "schematic");
      const finding = WaffleERCFindings.fromERC({class:"Warning", check:"unconnectedPins", text:"Unconnected pin",
        documentId:sheet.id, objectId:sheet.items.find(i => i.kind === "part").id});
      const click = text => [...document.querySelectorAll(".drc-insp-action")].find(b => b.textContent === text).click();
      const open = () => { h.selectDocument(sheet.id); inspector.open(h, finding); };
      window.waiveProblem = () => { open(); click("Waive…"); };
      const messages = globalThis.WaffleMessages;
      let reveals = 0, release;
      const gate = new Promise(resolve => {release = resolve;});
      const loaded = gate.then(() => parts);
      // Hold both inspector actions while the UI kit and Messages load.
      globalThis.WaffleLazy = {...lazy, need: name => name === "WaffleMessages" ? gate :
        Array.isArray(name) && name.includes("WaffleDRCWaivers") ? loaded : lazy.need(name)};
      const launch = () => {
        open();
        globalThis.WaffleMessages = null;
        click("Show in Messages");
        globalThis.WaffleMessages = {...messages, revealProblem:v => { if (v === finding) reveals++; return true; }};
        click("Waive…");
      };
      launch();
      await h.replaceProject(Waffle.clone(h.project()), {force:true, dirty:false});
      release();
      await loaded;
      const stale = {reveals, prompt:!!document.querySelector(".drc-waive-dialog[open]")};
      launch();
      await loaded;
      globalThis.WaffleMessages = messages;
      globalThis.WaffleLazy = lazy;
      return {stale, reveals};
    });
    assert.deepEqual(result, {stale:{reveals:0, prompt:false}, reveals:1});
    const prompt = page.getByRole("dialog", {name:"Waive problem"});
    await prompt.getByRole("textbox", {name:"Note"}).fill("old");
    await page.evaluate(() => WaffleNavHost.replaceProject(Waffle.clone(WaffleNavHost.project()), {force:true, dirty:false}));
    await prompt.waitFor({state:"detached"});
    assert.equal(await page.evaluate(() => WaffleNavHost.project().waivers?.list.length || 0), 0);
    await page.evaluate(() => window.waiveProblem());
    await prompt.getByRole("textbox", {name:"Note"}).fill("current");
    // As Waive violation: another window's edit of the part refuses it and says so, one elsewhere does not.
    await refresh(page, sheet => { const part = sheet.items.find(i => i.kind === "part"); sheet.was = part.def; part.def += " 2"; });
    await prompt.getByRole("button", {name:"Waive", exact:true}).click();
    await prompt.getByText("The schematic changed. Open the problem again.").waitFor();
    await refresh(page, sheet => { sheet.items.find(i => i.kind === "part").def = sheet.was; });
    await prompt.getByRole("button", {name:"Waive", exact:true}).click();
    await prompt.waitFor({state:"detached"});
    assert.deepEqual(await page.evaluate(() => WaffleNavHost.project().waivers.list.map(w => w.note)), ["current"]);
    assert.deepEqual(page.errors, []);
    console.log("PASS inspector: delayed waiver and Messages, replaced project during note entry, current waiver");
  } finally { await page.close(); }
}

async function testpoints(browser) {
  const page = await openDemo(browser);
  try {
    const tpm = page.getByRole("dialog", {name: "Testpoint manager"});
    await page.evaluate(async () => { await WaffleLazy.need("WaffleTestpointManager"); WaffleNavHost.act("testpoint-manager"); });
    await tpm.waitFor();
    const filter = tpm.getByRole("searchbox", {name: "Filter nets"});
    assert.ok(await focused(page, filter), "focus starts on the filter");
    const items = () => page.evaluate(() => JSON.stringify(WaffleNavHost.doc().items));
    const before = await items();
    await page.keyboard.press("Enter");
    assert.equal(await items(), before, "Enter in the filter assigns nothing");
    assert.ok(await tpm.isVisible());
    const summary = tpm.locator(".ui-dialog-status");
    assert.match(await summary.textContent(), /^0 of \d+ nets covered \(0 %\)/);
    await tpm.getByRole("button", {name: "Auto-assign", exact: true}).click();
    assert.match(await summary.textContent(), /^Assigned [1-9]\d* fabrication testpoint/, "Auto-assign assigns testpoints");
    assert.notEqual(await items(), before);
    // Export CSV… writes the testpoints as main does: its header, then one line per assigned testpoint.
    await page.evaluate(() => { window.__exports = []; WaffleIO.exportFile = async (name, text) => { window.__exports.push({name, text}); return true; }; });
    await tpm.getByRole("button", {name: "Export CSV…", exact: true}).click();
    await page.waitForFunction(() => window.__exports.length === 1);
    const csv = await page.evaluate(() => window.__exports[0]);
    assert.match(csv.name, /-testpoints\.csv$/);
    const lines = csv.text.split("\r\n");
    assert.equal(lines[0], "Net,Type,Object,Side,X (mm),Y (mm),Diameter (mm),Drill (mm)", "the CSV header");
    assert.ok(lines.length > 2 && lines.slice(1, -1).every(l => /^[^,]+,(Fabrication|Assembly),/.test(l)), "one comma-separated line per testpoint");
    const assigned = await confirmBulk(page, tpm, "Clear all", "Clear all fabrication testpoints?", items, {
      change: board => { const via = board.items.find(i => i.fabTestpoint); [via.was, via.fabTestpoint] = [via.fabTestpoint, "Both"]; },
      restore: board => { const via = board.items.find(i => i.was); via.fabTestpoint = via.was; delete via.was; }});
    assert.match(await summary.textContent(), /^Cleared [1-9]\d* testpoint assignment/, "Clear all clears them");
    assert.equal(await items(), before, "and the board is as it was");
    await tpm.getByRole("button", {name: "Close", exact: true}).click();
    await tpm.waitFor({state: "detached"});
    await page.evaluate(() => WaffleNavHost.act("undo"));
    assert.equal(await items(), assigned, "Undo restores the assignments");
    await page.evaluate(() => WaffleNavHost.act("redo"));
    assert.equal(await items(), before, "Redo clears them");
    // With every net assigned, no key walk from the filter clears more than one net (main: a row's Clear); the row
    // actions are named for their net.
    const covered = () => page.evaluate(() => { const h = WaffleNavHost, d = h.doc(); return WaffleTestpointManager.analyze(d, h.defs(), WaffleRules.effective(d, h.project()), {project: h.project()}).summary.fabCovered; });
    // The command is taken only once the closed manager has left the modal stack: ask until it opens.
    const open = () => page.waitForFunction(() => document.querySelector("dialog.tpm-dialog[open]") || void WaffleNavHost.act("testpoint-manager"), null, {polling: 100});
    await open();
    await tpm.getByRole("button", {name: "Auto-assign", exact: true}).click();
    assert.ok(await covered() > 1);
    assert.ok(await tpm.getByRole("button", {name: /^Clear testpoint on /}).first().isVisible(), "a row's Clear is named for its net");
    await page.keyboard.press("Escape");
    await walks(page, open, covered, 1, "Testpoint manager");
    assert.deepEqual(page.errors, []);
    console.log("PASS testpoint manager: Enter in the filter, Auto-assign, Export CSV…, Clear all, Close, key walks");
  } finally { await page.close(); }
}

async function ruleSets(browser) {
  const page = await openDemo(browser);
  try {
    const sets = page.getByRole("dialog", {name: "Design rule sets"});
    const names = () => page.evaluate(() => (WaffleRules.effective(WaffleNavHost.doc(), WaffleNavHost.project()).ruleSets || []).map(s => s.name));
    await page.evaluate(async () => { await WaffleLazy.need("WaffleRuleSets"); WaffleNavHost.act("rule-sets"); });
    await sets.waitFor();
    // Enter in the filter keeps the dialog open.
    await sets.getByRole("searchbox", {name: "Filter rules"}).focus();
    await page.keyboard.press("Enter");
    assert.ok(await sets.isVisible(), "Enter in the filter keeps the dialog");
    // + names a new set in place: Escape drops it, Enter creates it.
    const add = sets.getByRole("button", {name: "New rule set", exact: true});
    await add.click();
    await sets.getByRole("textbox", {name: "Rule set name"}).waitFor();
    await page.keyboard.press("Escape");
    assert.ok(await sets.isVisible(), "Escape ends the naming, not the dialog");
    assert.ok(await focused(page, add), "a dropped name gives the focus back to +");
    assert.deepEqual((await names()).filter(n => n === "Bench"), []);
    await add.click();
    await sets.getByRole("textbox", {name: "Rule set name"}).fill("Bench");
    await page.keyboard.press("Enter");
    await sets.getByRole("option", {name: /Bench/, selected: true}).waitFor();
    assert.ok((await names()).includes("Bench"), "Enter creates the set");
    assert.equal(await sets.locator(".ui-split-meta").textContent(), "Active: Board rules");
    await sets.getByRole("button", {name: "Close", exact: true}).click();
    await sets.waitFor({state: "detached"});
    // No key walk on either tab removes a set or a rule (main: none did).
    const held = () => page.evaluate(() => { const h = WaffleNavHost, r = WaffleRules.effective(h.doc(), h.project()); return (r.ruleSets || []).length + r.list.length + WaffleRuleSets.list(h.project()).length; });
    const openOn = tab => async () => {
      await page.evaluate(() => WaffleNavHost.act("rule-sets")); await sets.waitFor();
      if (tab) { await sets.getByRole("tab", {name: /^Fab and library presets/}).click(); await sets.getByRole("option").filter({hasText: /^JLC 2-layer/}).click(); }
    };
    await walks(page, openOn(false), held, 0, "Rule sets, Board sets");
    await walks(page, openOn(true), held, 0, "Rule sets, presets");
    assert.deepEqual(page.errors, []);
    console.log("PASS rule sets: Enter in the filter, + named in place, Escape and Enter");
  } finally { await page.close(); }
}

async function projectOptions(browser) {
  const page = await openDemo(browser);
  try {
    const opts = page.getByRole("dialog", {name: /^Project options · /});
    const level = () => page.evaluate(() => WaffleERC.settings(WaffleNavHost.project()).checks.duplicateDesignators ?? null);
    const open = async () => { await page.evaluate(async () => { await WaffleLazy.need("WaffleERCUI"); WaffleNavHost.act("erc"); }); await opts.waitFor(); };
    await open();
    const restore = opts.getByRole("button", {name: "Restore defaults", exact: true});
    assert.ok(await restore.isDisabled(), "Restore defaults is off while nothing is overridden");
    const before = await level();
    const group = opts.locator(".ui-settings-row").first();
    await group.locator(".ui-segment").filter({hasText: "Fatal"}).click();
    assert.ok(!await restore.isDisabled(), "an override turns Restore defaults on");
    await opts.getByRole("button", {name: "Cancel", exact: true}).click();
    await opts.waitFor({state: "detached"});
    assert.equal(await level(), before, "Cancel drops the change");
    await open();
    await opts.locator(".ui-settings-row").first().locator(".ui-segment").filter({hasText: "Fatal"}).click();
    await opts.getByRole("button", {name: "Save", exact: true}).click();
    await opts.waitFor({state: "detached"});
    assert.notEqual(await page.evaluate(() => JSON.stringify(WaffleERC.settings(WaffleNavHost.project()).checks)),
      await page.evaluate(() => JSON.stringify(WaffleERC.defaults().checks)), "Save stores the changed check");
    assert.deepEqual(page.errors, []);
    console.log("PASS project options: Restore defaults, Cancel and Save");
  } finally { await page.close(); }
}

async function rulesEditor(browser) {
  const page = await openDemo(browser);
  try {
    const rules = page.getByRole("dialog", {name: "Rules and constraints"});
    const stored = () => page.evaluate(() => JSON.stringify(WaffleNavHost.project().rules));
    const open = async () => { await page.evaluate(async () => { await WaffleLazy.need(WaffleLazy.forAction("rules", "pcb") || []); WaffleNavHost.act("rules"); }); await rules.waitFor(); };
    const untick = () => rules.locator("table.rules-table input[type=checkbox]").first().click();
    // A project nobody gave rules reads the defaults: the first Apply stores them.
    await page.evaluate(() => { const h = WaffleNavHost; h.edit(() => { delete h.project().rules; }, "Default rules", undefined, [{fields: ["rules"]}]); });
    await open();
    assert.match(await rules.locator(".rules-footer [role=status] .ui-status-text").textContent(), /^\d+ rules$/, "the footer counts the rules");
    const base = await stored();
    await untick();
    await rules.getByRole("button", {name: "Apply", exact: true}).click();
    await rules.locator(".rules-footer [role=status] .ui-status-text", {hasText: "Rules applied."}).waitFor();
    assert.ok(await rules.isVisible(), "Apply keeps the editor open");
    let applied = await stored();
    assert.notEqual(applied, base, "Apply stores the rules");
    // The default rules are stored under new ids: a second Apply in the same editor changes those rules and keeps their
    // ids, which waivers and typed formulas name.
    const kept = () => page.evaluate(() => WaffleNavHost.project().rules.list.map(r => r.id).sort());
    const ids = await kept();
    await untick();
    await rules.getByRole("button", {name: "Apply", exact: true}).click();
    await page.waitForFunction(was => JSON.stringify(WaffleNavHost.project().rules) !== was, applied);
    assert.deepEqual(await kept(), ids, "a second Apply keeps the rules' ids");
    applied = await stored();
    // The tab's × on unsaved changes asks; Cancel keeps the tab, Don't save drops the changes.
    await untick();
    await page.evaluate(() => { const t = document.querySelector('#document-tabs .view-tab[data-view="rules"]'); t.dispatchEvent(new MouseEvent("auxclick", {button: 1, bubbles: true})); });
    const ask = page.locator("dialog.doc-tabs-dialog[open]");
    await ask.waitFor();
    assert.match(await ask.locator("h2").textContent(), /Rules and constraints/);
    await ask.getByRole("button", {name: "Cancel", exact: true}).click();
    await ask.waitFor({state: "detached"});
    assert.ok(await rules.isVisible(), "Cancel keeps the editor");
    await page.evaluate(() => { const t = document.querySelector('#document-tabs .view-tab[data-view="rules"]'); t.dispatchEvent(new MouseEvent("auxclick", {button: 1, bubbles: true})); });
    await ask.getByRole("button", {name: "Don’t save", exact: true}).click();
    await rules.waitFor({state: "detached"});
    assert.equal(await stored(), applied, "Don't save drops the unsaved change");
    // A Rules tab still owns its original board after visiting another document.
    await open();
    await untick();
    await page.evaluate(() => {
      const h = WaffleNavHost;
      WaffleDocViews.showCanvas();
      h.selectDocument(h.project().documents.find(d => d.kind === "schematic").id);
      WaffleDocViews.show("rules");
    });
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().kind), "schematic");
    await page.evaluate(() => WaffleDocViews.showCanvas());
    await open();
    assert.ok(await rules.evaluate(d => d.unsaved()), "opening Rules again reveals the existing draft");
    await rules.getByRole("button", {name: "Save", exact: true}).click();
    await rules.waitFor({state: "detached"});
    assert.notEqual(await stored(), applied, "Save stores the rules");
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().kind), "schematic", "Save keeps the user's active sheet");

    await open();
    await rules.getByRole("button", {name: "Save and run DRC"}).click();
    await rules.waitFor({state: "detached"});
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().kind), "pcb", "DRC returns to the Rules board");

    // Equal IDs do not let a replacement board inherit a pending edit.
    await open();
    await untick();
    const before = await stored();
    await page.evaluate(() => {
      const h = WaffleNavHost, docs = h.project().documents, i = docs.findIndex(d => d.kind === "pcb");
      h.edit(() => { docs[i] = Waffle.clone(docs[i]); }, "Replace the board");
    });
    await rules.getByRole("button", {name: "Save", exact: true}).click();
    await rules.getByText(/Reopen the Rules editor/).waitFor();
    assert.equal(await stored(), before);
    assert.ok(await rules.evaluate(d => d.unsaved()), "the stale draft remains available");
    assert.deepEqual(page.errors, []);
    console.log("PASS rules and constraints: Apply, the tab's question (Cancel, Don't save), Save");
  } finally { await page.close(); }
}

// Edit calculation (the saved notebook's rail-calc): an empty assertion's error goes under its field and nothing is
// saved; its trash removes it and the focus stays in the dialog; Save calculation stores the display unit.
async function calculation(browser) {
  const page = await openDemo(browser);
  try {
    const fs = require("node:fs"), dir = path.join(__dirname, "../fixtures/format-2/notebook");
    const members = ["Notebook.waffle", "Notebook.wsch", ...fs.readdirSync(path.join(dir, "assets")).map(n => "assets/" + n)]
      .map(n => [n, fs.readFileSync(path.join(dir, n)).toString("base64")]);
    await page.evaluate(async members => {
      const [browserProject] = await WaffleLazy.need(["WaffleBrowserProject"]), host = WaffleNavHost;
      const files = new Map(members.map(([n, d]) => [n, Uint8Array.from(atob(d), c => c.charCodeAt(0))]));
      if (!await host.openFiles([{name: "Notebook.waffle", folderProject: browserProject.create("Notebook.waffle", files, {temporary: false})}])) throw Error("notebook");
      await host.selectDocument("notebook-sheet");
      host.select(["rail-calc"], "rail-calc");
    }, members);
    const record = () => page.evaluate(() => JSON.stringify(WaffleNavHost.doc().items.find(i => i.id === "rail-calc").calculation));
    const before = await record();
    await page.getByRole("button", {name: "Edit calculation", exact: true}).click();
    const dlg = page.getByRole("dialog", {name: "Edit calculation", exact: true});
    await dlg.waitFor();
    assert.ok(await focused(page, dlg.getByRole("textbox", {name: "Expression"})), "focus starts on the expression");
    const count = await dlg.getByRole("textbox", {name: "Assertion"}).count();
    await dlg.getByRole("button", {name: "Add assertion", exact: true}).click();
    const fresh = dlg.getByRole("textbox", {name: "Assertion"}).nth(count);
    assert.ok(await focused(page, fresh), "Add assertion focuses the new field");
    await dlg.getByRole("button", {name: "Save calculation", exact: true}).click();
    await dlg.locator(".ui-prop-error", {hasText: "Enter a predicate or remove the empty assertion."}).waitFor();
    assert.equal(await fresh.getAttribute("aria-invalid"), "true", "the error is the empty field's");
    assert.equal(await record(), before, "a refused save stores nothing");
    await dlg.getByRole("button", {name: "Remove assertion " + (count + 1), exact: true}).click();
    assert.equal(await dlg.getByRole("textbox", {name: "Assertion"}).count(), count, "the trash removes its assertion");
    assert.ok(await page.evaluate(() => !!document.activeElement.closest("dialog[open]")), "the focus stays in the dialog");
    await dlg.getByRole("textbox", {name: "Display unit"}).fill("mV");
    await dlg.getByRole("button", {name: "Save calculation", exact: true}).click();
    await dlg.waitFor({state: "detached"});
    assert.equal(JSON.parse(await record()).displayUnit, "mV", "Save calculation stores the display unit");
    assert.deepEqual(page.errors, []);
    console.log("PASS edit calculation: focus, an assertion's error under it, its trash, Save calculation");
  } finally { await page.close(); }
}

// The DRC run's rows in Messages keep the engine's order; a width typed in mil while the Rules editor shows mil is
// stored as mil (8 mil = 0.2032 mm) and reads back as 8.
async function orderAndUnits(browser) {
  const page = await openDemo(browser);
  try {
    await narrowTrack(page);
    await page.evaluate(() => { const h = WaffleNavHost, d = h.doc();
      h.edit(() => d.items.push({id: "qa-o2", kind: "track", layer: "Top", net: "QA O2", width: .02, points: [[4, 8], [8, 8]]},
        {id: "qa-o3", kind: "track", layer: "Top", net: "QA O3", width: .03, points: [[4, 10], [8, 10]]}), "more narrow tracks"); });
    await page.evaluate(async () => { await WaffleLazy.need(["WaffleMessages"]); WaffleNavHost.act("drc"); });
    await page.waitForFunction(() => (WaffleMessages.messages() || []).filter(m => m.drc).length >= 5);
    const order = await page.evaluate(() => {
      const h = WaffleNavHost, d = h.doc(), key = v => v.type + ":" + (v.id || "") + ":" + (v.otherId || "");
      const shown = WaffleMessages.messages().filter(m => m.drc).map(m => key(m.drc)), set = new Set(shown);
      const engine = WaffleRules.drc(d, h.defs(), WaffleRules.effective(d, h.project()), {limit: 5000}).violations.map(key).filter(k => set.has(k));
      return {shown: shown.filter(k => engine.includes(k)).slice(0, 5), engine: engine.slice(0, 5)};
    });
    assert.ok(order.engine.length >= 5, "five engine violations to compare");
    assert.deepEqual(order.shown, order.engine, "Messages lists the first five violations in the engine's order");

    const rules = page.getByRole("dialog", {name: "Rules and constraints"});
    const open = async () => { await page.evaluate(async () => { await WaffleLazy.need(WaffleLazy.forAction("rules", "pcb") || []); WaffleNavHost.act("rules"); }); await rules.waitFor(); };
    await open();
    await rules.getByRole("group", {name: "Display units"}).getByRole("button", {name: "mil", exact: true}).click();
    await rules.locator('[data-key^="rule:"]').filter({hasText: /^Width$/}).first().click();
    const minWidth = rules.getByLabel(/^Min width \(/);
    await minWidth.fill("8"); await minWidth.press("Tab");
    await rules.getByRole("button", {name: "Save", exact: true}).click();
    await rules.waitFor({state: "detached"});
    const stored = await page.evaluate(() => WaffleRules.effective(WaffleNavHost.doc(), WaffleNavHost.project()).list.find(r => r.type === "width" && r.name === "Width").min);
    assert.ok(Math.abs(stored - .2032) < 1e-9, "8 typed in mil is stored as 0.2032 mm (" + stored + ")");
    await open();
    await rules.locator('[data-key^="rule:"]').filter({hasText: /^Width$/}).first().click();
    assert.equal(await rules.getByLabel(/^Min width \(/).inputValue(), "0.2032", "it reads back as 0.2032 mm");
    await rules.getByRole("group", {name: "Display units"}).getByRole("button", {name: "mil", exact: true}).click();
    assert.equal(await rules.getByLabel(/^Min width \(/).inputValue(), "8", "and as 8 mil");
    await page.evaluate(() => { WaffleRules.units?.remember?.("mm"); WaffleDocViews.close("rules"); });
    assert.deepEqual(page.errors, []);
    console.log("PASS DRC rows in the engine's order; a width typed in mil stays mil");
  } finally { await page.close(); }
}

// Constraint manager: a tool in the bottom dock, the dock tab its title with the failing count as its badge; units in
// the cells; Escape closes it, as on main; no key walk from the opening focus removes a rule.
async function constraintManager(browser) {
  const page = await openDemo(browser);
  try {
    const tool = page.locator(".ui-tool-surface:has(.cm-tool)");
    const open = () => page.waitForFunction(() => document.querySelector(".cm-tool .cm-search") || void WaffleNavHost.act("constraints"), null, {polling: 100});
    await page.evaluate(async () => { await WaffleLazy.need(WaffleLazy.forAction("constraints", "pcb") || []); });
    await open();
    await tool.waitFor();
    assert.ok(await page.getByRole("tab", {name: /^Constraint manager/}).first().isVisible(), "the dock tab names the tool");
    assert.match(await page.locator(".ui-tool-strip-lead .ui-badge, .ui-tool-head .ui-badge").first().textContent(), /^\d+ failing$/, "the failing count is the tab's badge");
    for (const name of ["Net classes", "Differential pairs", "Matched groups", "Return path"]) assert.ok(await tool.getByRole("tab", {name, exact: true}).isVisible(), name);
    assert.equal(await tool.locator('.ui-sheet-sort[data-key="widthMin"]').textContent(), "Width min", "the header carries no unit");
    assert.match(await tool.locator('tbody td[data-c="widthMin"]').first().textContent(), /^\d+(\.\d+)?\u00a0mm$/, "the cell does");
    assert.match(await tool.locator(".ui-tool-foot .ui-status-line:not(.cm-status) .ui-status-text").textContent(), /^Sensor board · Nets: \d+ rows · /);
    assert.ok(await focused(page, tool.locator(".cm-search")), "focus starts on Filter rows");
    await page.keyboard.press("Escape");
    await tool.waitFor({state: "detached"});
    const rules = () => page.evaluate(() => WaffleRules.effective(WaffleNavHost.doc(), WaffleNavHost.project()).list.length);
    await walks(page, async () => { await open(); await tool.waitFor(); }, rules, 0, "Constraint manager");
    // With many nets only the grid scrolls, under a wheel too, and rows fill it wherever it stands; an empty sheet says so.
    await page.evaluate(() => { const h = WaffleNavHost; h.edit(() => { for (let i = 0; i < 100; i++) h.doc().items.push({id: "qa-net" + i, kind: "track", layer: "Top", net: "QA" + i, width: .2, points: [[2, 2 + i / 10], [3, 2 + i / 10]]}); }, "Add nets"); });
    await open(); await tool.waitFor();
    const grid = tool.locator(".ui-sheet-wrap").first(), box = await tool.locator(".ui-tool-content").boundingBox();
    await page.mouse.move(box.x + 200, box.y + box.height - 40); await page.mouse.wheel(0, 1500);
    await page.waitForFunction(() => document.querySelector(".cm-tool .ui-sheet-wrap").scrollTop > 1000);
    const under = await grid.evaluate(n => { const r = n.getBoundingClientRect(); return [90, r.height / 2 + 20, r.height - 12].map(y => !!document.elementFromPoint(r.x + 60, r.y + y)?.closest("tr[data-r]")); });
    assert.deepEqual(under, [true, true, true], "rows fill the grid after a scroll");
    assert.equal(await tool.locator(".ui-tool-content").evaluate(n => n.scrollHeight - n.clientHeight), 0, "the tool itself does not scroll");
    for (const tab of await tool.locator(".cm-tab").all()) { await tab.click();
      const [rows, empty] = await tool.evaluate(n => ["tr[data-r], .cm-mtx", ".ui-empty"].map(s => [...n.querySelectorAll(s)].filter(e => e.checkVisibility()).length));
      assert.equal(empty, rows ? 0 : 1, "an empty state exactly where there are no rows: " + await tab.textContent());
      assert.ok(await tool.getByRole("tabpanel", {name: await tab.textContent(), exact: true}).isVisible(), "the sheet shown is the tab's panel"); }
    // The keyboard stays in an empty state while the design changes, and goes to the grid when its rows come.
    const edit = net => page.evaluate(net => { const h = WaffleNavHost; h.edit(() => { h.doc().items.push({id: "qa-more" + net, kind: "track", layer: "Top", net, width: .2, points: [[4, 2], [5, 2]]}); }, "Add a net"); }, net);
    const keyboard = () => page.evaluate(() => { const n = document.activeElement; return n.matches(".ui-sheet-wrap") ? "grid" : n.textContent.trim().slice(0, 20); });
    await tool.getByRole("tab", {name: "xSignals", exact: true}).click();
    const make = tool.getByRole("button", {name: "xSignals…", exact: true}); await make.focus(); await edit("QAX");
    await page.waitForTimeout(300);
    assert.equal(await keyboard(), "xSignals…", "an edit leaves the keyboard on the empty tab's command");
    await tool.getByRole("tab", {name: "Nets", exact: true}).click();
    await tool.locator(".cm-search").fill("no such net");
    const all = tool.getByRole("button", {name: "Show all rows", exact: true}); await all.press("Enter"); await all.waitFor({state: "detached"});
    assert.equal(await keyboard(), "grid", "Show all rows gives the keyboard to the rows");
    assert.deepEqual(page.errors, []);
    console.log("PASS constraint manager: dock tab and badge, sentence-case sheets, units in cells, Escape, key walks, 100 nets, empty sheets");
  } finally { await page.close(); }
}

const run = async browser => {
  for (const suite of [fixes, waiving, inspector, testpoints, ruleSets, projectOptions, rulesEditor, orderAndUnits, constraintManager, calculation]) await suite(browser);
};
module.exports = run;
if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  (async () => {
    const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
    try { await run(browser); } finally { await browser.close(); }
  })().catch(e => { console.error(e); process.exitCode = 1; });
}
