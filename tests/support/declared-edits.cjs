"use strict";
// Shared by the tests/history/browser-declared-edits-*.cjs modules. Each of them drives first-party
// edit call sites in the real editor with strict journal verification on: the undo store follows
// every declared record with a full comparison of the project and throws when the edit changed
// something it did not declare (app/kernel/transactions/undo-store.js).
//
// open(browser) gives a page with the verification on and a small project (one sheet, one board).
// step(page, label, run) performs one action and checks that it
//   - changed the project,
//   - was recorded from its declaration (a declared record, and no comparison of the whole project),
//   - did not compare every library definition (unless the step says {library: true}: an edit that
//     rewrites the library as a whole),
//   - undoes to the bytes before it and redoes to the bytes after it, and after each undo and redo the
//     store's full comparison finds the project as the replay left it (nothing the editor changed after
//     the restore went unreported).
// run is a function of the page (Playwright calls, or page.evaluate of an in-page action).
const assert = require("node:assert/strict"), path = require("node:path"), {pathToFileURL} = require("node:url");

async function open(browser, {viewport = {width: 1400, height: 960}, setup} = {}) {
  const page = await browser.newPage({viewport}), errors = [];
  page.on("pageerror", e => errors.push(e.message));
  page.setDefaultTimeout(9000);
  await page.addInitScript(() => { globalThis.ATRIUM_UNDO_VERIFY = "throw"; });
  await page.goto(pathToFileURL(path.resolve(__dirname, "../../app/index.html")).href);
  await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
  await page.waitForFunction(() => globalThis.WaffleNavHost?.doc().kind === "pcb");
  await page.evaluate(async () => {
    await WaffleLazy.need(["WaffleUndoStore", "WafflePCBEdit"]);
    const A = Waffle, h = WaffleNavHost, p = A.project("Declared edits", WaffleParts.catalogue), [s, b] = p.documents;
    s.id = "sheet"; b.id = "board"; s.grid = 1;
    const def = id => p.library.find(d => d.id === id);
    for (const [id, x, y] of [["R1", 0, 0], ["R2", 13, 10], ["R3", 40, 20]])
      s.items.push({id, kind: "part", ref: id, def: "std-r", value: "10k", x, y, angle: 0, pinNets: {}});
    const pin = A.pins(s.items[0], def("std-r"), "schematic")[0].at;
    s.items.push({id: "wire", kind: "wire", points: [pin, [pin[0] - 10, pin[1]]]},
      {id: "frame", kind: "textframe", text: "Sheet note", x: 18, y: -20, w: 12, h: 8});
    for (const [id, x, y, num] of [["br", 10, 10, 1], ["br2", 26, 20, 2]]) {
      const item = {id, kind: "part", ref: "R" + num, def: "std-r", value: "10k", x, y, angle: 0, layer: "Top", pinNets: {1: "A" + num, 2: "B" + num}};
      b.items.push(item);
      for (const pad of A.pins(item, def(item.def), "pcb")) {
        const at = [pad.at[0] + (pad.at[0] < x ? -4 : 4), pad.at[1]], net = item.pinNets[pad.number];
        b.items.push({kind: "track", id: "track" + net, net, layer: "Top", width: .25, points: [pad.at, at]},
          {kind: "via", id: "via" + net, net, layer: "Multi", x: at[0], y: at[1], diameter: .6, drill: .3});
      }
    }
    b.outline = [[0, 0], [40, 0], [40, 30], [0, 30]];
    await h.replaceProject(p, {force: true, dirty: false});
    globalThis.WaffleStartPage?.close();
    h.selectDocument(b.id); h.setTool("select"); h.view().fit(b, h.defs()); h.redraw();
    WaffleJournal.record(p); WaffleUndoStore.prime();
  });
  if (setup) await page.evaluate(setup);
  await page.evaluate(() => { WaffleJournal.sync(WaffleNavHost.project()); });
  page.declaredErrors = errors;
  return page;
}

// Live pours refill in the background after an edit, an undo and a redo, and sign their new copper.
const poured = page => page.waitForFunction(() => !globalThis.WafflePolygonPour?.live.busy);

// The project's bytes and the store's counters, after everything pending is recorded. Recording
// throws here when an edit changed something it did not declare.
const state = page => page.evaluate(() => {
  const U = WaffleJournal, h = WaffleNavHost;
  U.sync(h.project());
  const s = U.stats();
  return {json: JSON.stringify(h.project()), scoped: s.scoped, full: s.full, missed: s.missed, restored: s.restored, library: s.library, defs: s.defs, steps: h.undoSteps().history.length};
});

// With verification on, an undo or redo leaves a whole-project check for the next sync (it throws when
// the project differs from what the replay left); it runs here, so that it does not land inside the next
// action.
const idle = page => page.evaluate(() => { const U = WaffleJournal, p = WaffleNavHost.project(); U.sync(p); });

// sent: the step sends an IDX file. Undo leaves what MCAD was sent as it is (mcad-panel.js keepSent).
const baselines = json => JSON.parse(json).documents.map(d => d.mcad?.baseline ?? null);
const withoutBaselines = json => JSON.stringify(JSON.parse(json), (k, v) => k === "mcad" ? {...v, baseline: null} : v);
async function step(page, label, run, {steps = 1, full = 0, library = false, sent = false} = {}) {
  await poured(page);
  await idle(page);
  const before = await state(page);
  await run(page);
  // (The input after a number field waits for its value, which waits for numeric-fields.js the first time: app/lazy.js.)
  await page.waitForFunction(([json, steps]) => WaffleNavHost.undoSteps().history.length >= steps && JSON.stringify(WaffleNavHost.project()) !== json,
    [before.json, before.steps + (steps ?? 0)]).catch(() => { /* the checks below say what is missing */ });
  await poured(page);
  const after = await state(page);
  assert.ok(after.json !== before.json, label + ": changed the project");
  assert.equal(after.missed, before.missed, label + ": declared everything it changed");
  assert.ok(after.scoped > before.scoped, label + ": was recorded from its declaration");
  assert.equal(after.full - before.full, full, label + ": did not compare the whole project");
  if (!library) assert.equal(after.library - before.library, 0, label + ": did not compare the whole library");
  if (steps != null) assert.equal(after.steps - before.steps, steps, label + ": undo steps");
  for (let i = after.steps - before.steps; i > 0; i--) await page.evaluate(() => WaffleNavHost.act("undo"));
  await poured(page);
  await idle(page);
  const undone = await state(page);
  if (sent) assert.deepEqual(baselines(undone.json), baselines(after.json), label + ": undo keeps the baseline that MCAD was sent");
  const [had, has] = [before.json, undone.json].map(json => sent ? withoutBaselines(json) : json);
  assert.ok(has === had, label + ": undo restores the project" + firstDifference(had, has));
  assert.equal(undone.missed, after.missed, label + ": after undo, nothing changed that the store did not record");
  assert.ok(undone.restored > after.restored, label + ": the undo was verified");
  for (let i = after.steps - before.steps; i > 0; i--) await page.evaluate(() => WaffleNavHost.act("redo"));
  await poured(page);
  await idle(page);
  const redone = await state(page);
  assert.ok(redone.json === after.json, label + ": redo restores the edit" + firstDifference(after.json, redone.json));
  assert.equal(redone.missed, after.missed, label + ": after redo, nothing changed that the store did not record");
  assert.ok(redone.restored > undone.restored, label + ": the redo was verified");
  assert.deepEqual(page.declaredErrors, [], label + ": no page error");
  return {before, after};
}
function firstDifference(a, b) {
  if (a === b) return "";
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return " (differs at " + i + ": …" + a.slice(Math.max(0, i - 60), i + 60) + "… / …" + b.slice(Math.max(0, i - 60), i + 60) + "…)";
}

// The same check with a declaration that leaves something out: the verification must throw.
async function caught(page, label, run) {
  let message = "";
  try { await run(page); await state(page); } catch (e) { message = String(e.message); }
  message ||= page.declaredErrors.splice(0).join("\n");
  assert.match(message, /did not report/, label + ": an incomplete declaration is caught");
  page.declaredErrors.length = 0;
}

module.exports = {open, step, state, idle, caught};
