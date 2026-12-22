"use strict";
// Project records and whole-design edits made from the editor shell that declare what they change:
// job sets and release records, revisions, proposals (the checked path of scripts, commands and AI
// tools), history restore, the guided tutorial's skipped steps and frame-to-sheet conversion. Each runs
// with strict journal verification, then is undone and redone (tests/support/declared-edits.cjs).
const assert = require("node:assert/strict");
const {open, step: checked, state, idle, caught} = require("../support/declared-edits.cjs");
// DECLARED_EDITS_TRACE=1 prints each step as it starts.
const step = (page, label, ...rest) => { if (process.env.DECLARED_EDITS_TRACE) console.log("  " + label); return checked(page, label, ...rest); };

const act = (page, name) => page.evaluate(name => WaffleNavHost.act(name), name);
const show = (page, id) => page.evaluate(id => { const h = WaffleNavHost; h.selectDocument(id); h.setTool("select"); h.select([]); h.view().fit(h.doc(), h.defs()); h.redraw(); h.flushChrome?.(); }, id);

async function jobSets(page) {
  await show(page, "board");
  await act(page, "output-jobs");
  const dialog = page.locator("dialog.rel-dialog[open]");
  // Focus starts on the job set, as it did before the dialog moved to the builder.
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Job set", null, {timeout: 5000})
    .catch(() => { throw Error("Release opens with focus on the Job set select"); });
  // A release of the design as opened (pre-flight wants it saved), then its record removed.
  await step(page, "record a release", async () => {
    await dialog.getByRole("button", {name: "Release", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.project().releases?.length === 1).catch(async e => { throw Error("No release was recorded: " + await dialog.locator(".ui-dialog-status").innerText() + " / " + e.message); });
  });
  await dialog.getByRole("tab", {name: /Releases/}).click();
  await dialog.getByRole("radio", {name: /^Compare to /}).check();
  // A pending removal belongs to this project even when another tab carries the same release ID: it closes there.
  await dialog.getByRole("button", {name: "Remove the B release (or A) from the history"}).click();
  const pending = page.locator("dialog[open]").filter({hasText: "Remove this release from the history"});
  await pending.waitFor();
  assert.ok(await page.evaluate(() => WaffleNavHost.openProject(JSON.parse(JSON.stringify(WaffleNavHost.project())), {dirty:false, forceNewSlot:true})));
  await pending.waitFor({state:"detached"});
  await dialog.waitFor({state:"detached"});
  assert.equal(await page.evaluate(() => WaffleNavHost.project().releases?.length), 1);
  await page.evaluate(() => WaffleNavHost.closeProjectEntry());
  assert.equal(await page.evaluate(() => WaffleNavHost.project().releases?.length), 1);
  await act(page, "output-jobs");
  await dialog.getByRole("radio", {name: /^Compare to /}).check();
  await step(page, "remove a release record", async () => {
    await dialog.getByRole("button", {name: "Remove the B release (or A) from the history"}).click();
    await page.locator("dialog[open]").filter({hasText: "Remove this release from the history"}).getByRole("button", {name: "Remove", exact: true}).click();
    await page.waitForFunction(() => !WaffleNavHost.project().releases);
  });
  await dialog.getByRole("tab", {name: /Outputs/}).click();
  await step(page, "save a job set", () => dialog.getByRole("button", {name: "Save a copy of this preset in the project"}).click());
  await step(page, "duplicate a job set", () => dialog.getByRole("button", {name: "Save a copy under a new name"}).click());
  await step(page, "delete a job set", async () => {
    await dialog.getByRole("button", {name: "Delete this job set"}).click();
    await page.locator("dialog[open]").filter({hasText: "Delete the job set"}).getByRole("button", {name: "Delete", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.project().outputJobs?.length === 1);
  });
  // A confirmation belonging to a closed release dialog cannot remove a job.
  await dialog.locator("#rel-job").selectOption("j:0");
  await dialog.getByRole("button", {name: "Delete this job set"}).click();
  const confirm = page.locator("dialog[open]").filter({hasText: "Delete the job set"});
  await confirm.waitFor();
  await dialog.evaluate(d => d.close());
  await confirm.getByRole("button", {name: "Delete", exact: true}).click();
  await confirm.waitFor({state: "hidden"});
  assert.equal(await page.evaluate(() => WaffleNavHost.project().outputJobs?.length), 1);
}

// The shared clipboard commands (the History session and MCP run the same adapters): record an edit, paste an entry.
async function clipboardCommands(page) {
  await show(page, "board");
  await page.evaluate(() => WaffleLazy.need(["WaffleVisualHistory", "WaffleClipHistory", "WaffleProposal"]));
  await step(page, "drop a clipboard entry on the canvas", async () => {
    const entries = await page.evaluate(() => WaffleClipHistory.list().length);
    await page.evaluate(() => { WaffleNavHost.select(["viaB2"]); WaffleNavHost.act("copy"); });
    await page.waitForFunction(n => WaffleClipHistory.list().length > n && WaffleClipHistory.list()[0].kind === "pcb", entries);
    const count = await page.evaluate(() => WaffleNavHost.doc().items.length);
    await page.evaluate(() => {
      const h = WaffleNavHost, r = h.canvas().getBoundingClientRect(), at = h.view().worldToScreen([14, 24]), data = new DataTransfer();
      data.setData("application/x-atrium-clip", WaffleClipHistory.list()[0].id);
      h.canvas().dispatchEvent(new DragEvent("drop", {bubbles: true, cancelable: true, clientX: r.left + at[0], clientY: r.top + at[1], dataTransfer: data}));
    });
    await page.waitForFunction(n => WaffleNavHost.doc().items.length > n, count);
  });
}

async function revisions(page) {
  await show(page, "board");
  await act(page, "revisions");
  const dialog = page.getByRole("dialog", {name: "Board revisions", exact: true});
  await step(page, "start a revision", () => dialog.getByRole("button", {name: /^Start Rev/}).click());
  await step(page, "revision notes", () => dialog.getByLabel("Revision notes").evaluate(n => { n.value = "First build"; n.dispatchEvent(new Event("change")); }));
  // Release without outputs: the checks run, failures are overridden with a reason, the design freezes.
  await dialog.getByRole("button", {name: /^Release Rev A…/}).click();
  await dialog.locator("#rev-outputs").uncheck();
  await dialog.getByRole("button", {name: "Run checks"}).click();
  await dialog.getByRole("button", {name: "Run checks again"}).waitFor();
  for (const why of await dialog.getByRole("textbox", {name: /^Reason to release despite/}).all()) await why.fill("Driver project");
  // A release is a point Undo does not cross (revisions-ui.js): it leaves no step to undo, and Undo keeps it.
  {
    await idle(page);
    await dialog.getByRole("button", {name: "Release Rev A", exact: true}).click();
    await page.waitForFunction(() => WaffleNavHost.project().revisions?.length === 1);
    await idle(page);
    const released = await state(page);
    assert.equal(released.steps, 0, "release a revision: the history before it is sealed");
    await page.evaluate(() => WaffleNavHost.act("undo"));
    await idle(page);
    assert.equal((await state(page)).json, released.json, "release a revision: Undo does not take it back");
  }
  if (await dialog.getByRole("button", {name: "Back", exact: true}).count()) await dialog.getByRole("button", {name: "Back", exact: true}).click();
  await step(page, "mark a revision obsolete", () => dialog.getByRole("button", {name: /^Mark Rev A obsolete/}).click());
  // The design replaced by a stored one (the library as a whole with it): the project's keys are taken out
  // and put back, and undo and redo put them back in their order too.
  await step(page, "start the next revision from a released one", async () => {
    await dialog.getByRole("button", {name: "Start the next revision from Rev A"}).click();
    await page.waitForFunction(() => WaffleNavHost.project().revision?.letter === "B");
  }, {library: true});
  await page.keyboard.press("Escape");
}

// A proposal: the difference between the project and an edited copy of it, applied through the checked path
// that scripts, Butter commands, macros and AI tools share. `how` picks the direct path or the staged one.
const propose = (page, edit, how = "checked") => page.evaluate(async ([edit, how]) => {
  await WaffleLazy.need(["WaffleProposal"]);
  const h = WaffleNavHost, p = h.project(), next = JSON.parse(JSON.stringify(p));
  new Function("p", "doc", edit)(next, id => next.documents.find(d => d.id === id));
  const {proposal} = WaffleProposal.build(p, next, {allowV1: false});
  if (!proposal) throw Error("The edit changed nothing.");
  const count = how === "staged" ? WaffleProposal.prepare(p, proposal, Waffle.validate).apply((change, touched, scope) => h.edit(change, "Proposal", touched, scope))
    : WaffleProposal.applyChecked(p, proposal, {validate: Waffle.validate, edit: (fn, _, touched, scope) => h.edit(fn, "Proposal", touched, scope)});
  if (!count) throw Error("The proposal was not applied.");
}, [edit, how]);

async function proposals(page) {
  await show(page, "board");
  await step(page, "proposal: change, add and remove objects on two documents", () => propose(page, `
    const b = doc("board"), s = doc("sheet");
    b.items.find(i => i.id === "viaA2").drill = .35;
    b.items = b.items.filter(i => i.id !== "trackA2");
    b.items.push({kind: "via", id: "v-new", net: "B2", layer: "Multi", x: 5, y: 5, diameter: .6, drill: .3});
    s.items.push({id: "note-new", kind: "textframe", text: "Added", x: 30, y: 0, w: 10, h: 6});`));
  await step(page, "proposal: fields of a document and of the project", () => propose(page, `
    doc("board").viaTemplates = [{name: "Small", diameter: .5, drill: .25}];
    doc("sheet").sheet = {...(doc("sheet").sheet || {}), params: {Title: "Power"}};
    p.parameters = {...(p.parameters || {}), Rev: "B"};`));
  await step(page, "proposal: a field inside a project record", () => propose(page, `p.parameters.Rev = "C"; p.parameters.Owner = "Lab";`));
  await step(page, "proposal: staged sets on an object, a document and the project", () => propose(page, `
    doc("board").items.find(i => i.id === "br").x = 12;
    doc("board").grid = .25;
    doc("sheet").sheet.params.Title = "Supply";
    p.parameters.Rev = "D";`, "staged"));
  await step(page, "proposal: a library entry", () => propose(page, `p.library.find(d => d.id === "std-c").value = "1 uF";`));
  await step(page, "proposal: a document added", () => propose(page, `p.documents.push({...Waffle.sheet("schematic", "Extra"), id: "extra"});`));
}

// A history restore: the reviewed difference between the design and an earlier state of it, written back.
const restore = (page, edit) => page.evaluate(async edit => {
  await WaffleLazy.need(["WaffleVisualHistory"]);
  const h = WaffleNavHost, p = h.project(), earlier = JSON.parse(JSON.stringify(p));
  new Function("p", "doc", edit)(earlier, id => earlier.documents.find(d => d.id === id));
  const result = WaffleHistoryEdits.restore(h, WaffleHistoryEdits.plan(JSON.parse(JSON.stringify(p)), earlier), "Restore from history");
  if (!result.applied) throw Error("Nothing was restored.");
}, edit);

async function historyRestore(page) {
  await show(page, "board");
  await step(page, "restore: objects changed, added and removed", () => restore(page, `
    const b = doc("board");
    b.items.find(i => i.id === "viaB2").diameter = .7;
    b.items = b.items.filter(i => i.id !== "trackB2");
    b.items.push({kind: "via", id: "v-old", net: "A2", layer: "Multi", x: 8, y: 22, diameter: .6, drill: .3});`));
  await step(page, "restore: fields of a document and of the project", () => restore(page, `
    doc("board").grid = 1.27;
    doc("board").outline[2] = [42, 31];
    p.parameters = {Rev: "A"};`));
  await step(page, "restore: a library entry with an object", () => restore(page, `
    p.library.find(d => d.id === "std-c").value = "10 nF";
    doc("sheet").items.find(i => i.id === "R3").value = "22k";`));
  // An earlier order: declared as a reorder of the objects it moves, not compared as a whole project.
  const swap = (list, a, b) => `{ const l = ${list}, i = l.findIndex(x => x.id === "${a}"), j = l.findIndex(x => x.id === "${b}"); [l[i], l[j]] = [l[j], l[i]]; }`;
  await step(page, "restore: objects put back in another order", () => restore(page, swap(`doc("board").items`, "br", "br2")));
  await step(page, "restore: definitions put back in another order", () => restore(page, swap("p.library", "std-r", "std-c")));
}

// The display units stay as they are across undo and redo: the editor puts them back after the restore
// and declares it, so the check that follows every undo and redo finds nothing it was not told.
async function units(page) {
  await show(page, "board");
  await idle(page);
  const s0 = await state(page), units = json => JSON.parse(json).units, viaX = json => JSON.parse(json).documents.find(d => d.id === "board").items.find(i => i.id === "viaA1").x;
  await page.evaluate(() => { const h = WaffleNavHost, via = h.doc().items.find(i => i.id === "viaA1"); h.edit(() => { via.x += 1; }, "Move", [via]); h.act("toggle-units"); });
  const s1 = await state(page);
  assert.equal(units(s1.json), "mil", "units: switched");
  await page.evaluate(() => WaffleNavHost.act("undo")); await idle(page);
  const s2 = await state(page);
  assert.equal(viaX(s2.json), viaX(s0.json), "units: the move is undone");
  assert.equal(units(s2.json), "mil", "units: kept across undo");
  assert.equal(s2.missed, s1.missed, "units: the editor declared the units it kept");
  assert.ok(s2.restored > s1.restored, "units: the undo was verified");
  await page.evaluate(() => WaffleNavHost.act("redo")); await idle(page);
  const s3 = await state(page);
  assert.equal(s3.json, s1.json, "units: redo");
  assert.equal(s3.missed, s1.missed);
  await page.evaluate(() => WaffleNavHost.act("toggle-units")); await idle(page);
  assert.equal(units((await state(page)).json), undefined);
  assert.deepEqual(page.declaredErrors, [], "units: no page error");
}

// The guided tutorial's "Skip this step" does each step for the user in a fresh practice project.
async function tutorial(browser) {
  const page = await open(browser);
  try {
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleTutorial"]);
      globalThis.tutorialRun = WaffleTutorial.create(WaffleNavHost, {ui: false, storage: null});
      if (await tutorialRun.begin() === false) throw Error("The tutorial did not start.");
    });
    // The steps that edit the design; the others (the checks, the outputs) only read it.
    const edits = ["led", "resistor", "connector", "wire", "power", "annotate", "eco", "shape", "place", "route", "autoroute", "pour"], done = [];
    for (;;) {
      const id = await page.evaluate(() => tutorialRun.state().step);
      if (!id || done.includes(id)) break;
      const skip = () => page.evaluate(async () => { if (!await tutorialRun.skip()) throw Error("Skip failed: " + tutorialRun.state().error); });
      // Annotate has work to do when a part has no number yet.
      if (id === "annotate") await page.evaluate(() => { const h = WaffleNavHost, part = h.doc().items.find(i => i.kind === "part" && /^R/.test(i.ref)); h.edit(() => { part.ref = "R?"; }, "Clear a designator", [part]); });
      if (edits.includes(id)) await step(page, "tutorial: skip " + id, skip); else await skip().catch(() => {});
      done.push(id);
    }
    for (const id of edits.filter(id => id !== "autoroute")) assert.ok(done.includes(id), "the tutorial skipped " + id + " (" + done.join(", ") + ")");
  } finally { await page.close(); }
}

// Closing a modified document's tab with Don't Save puts the document back as it was saved, in one undo step.
async function dontSave(browser) {
  const page = await open(browser);
  try {
    await show(page, "board");
    // The tabs note each document's saved state at an idle moment after the project opens; the edit comes after it.
    await page.waitForTimeout(700);
    await page.evaluate(() => { WaffleDocTabs.capture(); const h = WaffleNavHost, via = h.doc().items.find(i => i.id === "viaA1"); h.edit(() => { via.drill = .4; h.doc().grid = .5; }, "Edit", [{doc: h.doc(), items: [via], fields: ["grid"]}]); });
    await step(page, "close a tab without saving", async () => {
      const closed = page.evaluate(() => WaffleDocTabs.run(WaffleNavHost, "close", {id: "board"}));
      await page.locator("dialog.doc-tabs-dialog[open]").getByRole("button", {name: "Don’t save"}).click();
      await closed;
    });
  } finally { await page.close(); }
}

async function test(browser) {
  await dontSave(browser);
  await tutorial(browser);
  const page = await open(browser);
  try {
    await jobSets(page);
    await proposals(page);
    await historyRestore(page);
    await clipboardCommands(page);
    await units(page);
    await revisions(page);
  } finally { await page.close(); }
}
module.exports = test;
if (require.main === module) {
  const {chromium} = require("../support/playwright.cjs");
  chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})})
    .then(async browser => { try { await test(browser); console.log("ok - declared shell edits (records)"); } finally { await browser.close(); } })
    .catch(e => { console.error(e); process.exit(1); });
}
