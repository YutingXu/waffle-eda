"use strict";
// Leaving a project (app/shell/project-io-staging/leave-project.js): one ordered transaction asks an editor tab, an unfinished review
// note, an unapplied table entry and the project's save prompt, in that order. A cancel at any step keeps the project
// and every piece of work; work changed while the destination loads asks again; and a foreign import's Discard deletes
// its recovery copy only when the switch commits, so a cancel after it keeps the copy.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), {pathToFileURL} = require("node:url");
const {waitUntil} = require("../support/page-checks.cjs");
const url = pathToFileURL(path.join(__dirname, "../../app/index.html")).href;
const kicad = fs.readFileSync(path.join(__dirname, "../fixtures/import/review/proto/p.kicad_pcb"), "utf8");
const PROMPTS = {tab: "Discard the probe tab?", note: "Discard the unfinished review note?", table: "Discard the table entry you have not applied?"};

async function boot(browser) {
  const page = await browser.newPage({viewport: {width: 1400, height: 900}, reducedMotion: "reduce"});
  page.errors = []; page.on("pageerror", e => page.errors.push(e.message)); page.setDefaultTimeout(10000);
  await page.goto(url);
  await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
  await page.locator("#doc-name", {hasText: "Sensor board"}).waitFor();
  // Answers come from __answers (true: discard, false: keep); every question is logged by its title.
  await page.evaluate(PROMPTS => {
    globalThis.__asked = []; globalThis.__answers = [];
    globalThis.confirm = text => { __asked.push(text); return __answers.length ? __answers.shift() : false; };
    globalThis.WaffleShell = {...WaffleShell, confirm: async (_, {title}) => confirm(title)};
    globalThis.__other = () => Waffle.project("Other project", WaffleParts.catalogue);
    globalThis.__PROMPTS = PROMPTS;
  }, PROMPTS);
  return page;
}

// An editor tab, a sticky note being edited, a table with a typed entry, and an unsaved project.
async function arrange(page) {
  await page.evaluate(async () => {
    const h = WaffleNavHost; h.selectDocument(h.project().documents.find(d => d.kind === "schematic").id);
    await WaffleLazy.need(["WaffleDocViews", "WaffleSheetWidgetEditor", "WaffleRichText"]);
    // A tab that remembers a Discard for its current draft, as the symbol and footprint editors do.
    const tab = globalThis.__tab = {draft: "first", discarded: null};
    WaffleDocViews.open("probe-tab", {title: "Probe", mount() {},
      mayDiscard: () => { if (tab.discarded === tab.draft) return true; if (!confirm(__PROMPTS.tab)) return false; tab.discarded = tab.draft; return true; },
      keep: () => { tab.discarded = null; }});
    WaffleDocViews.showCanvas();
  });
  // A sticky note, placed from the / palette and finished once.
  await page.locator("#canvas").focus(); await page.keyboard.press("/");
  const palette = page.locator("dialog[open]").last();
  await palette.locator("input").first().fill("Sticky note");
  await palette.getByRole("option", {name: /Sticky note/i}).first().click(); await palette.waitFor({state: "hidden"});
  await page.getByRole("textbox", {name: "Engineering note"}).fill("Reviewed");
  await page.getByRole("button", {name: "Finish editing"}).click();
  await page.evaluate(async () => {
    const h = WaffleNavHost, table = WaffleSheetWidgets.make("table", [12, 20]);
    globalThis.__note = h.selection()[0];
    h.edit(() => { h.doc().items.push(table); }, "Place table", [table]);
    await WafflePrefs.set("butter.tables", true);
    h.select([table.id], table.id); WaffleSheetWidgetEditor.open(table.id, h);
  });
  await page.getByRole("button", {name: "Upgrade to full table"}).click();
  const dialog = page.getByRole("dialog", {name: "Edit table", exact: true});
  await dialog.getByRole("grid").waitFor();
  await dialog.getByRole("textbox", {name: "Cell contents or formula"}).fill("Typed, not applied");
  await page.evaluate(async () => {
    const h = WaffleNavHost; await WaffleRichTextEditor.open(h, h.doc().items.find(i => i.id === __note));
    const root = document.querySelector(".rn-editor"); root.firstElementChild.append(" with an unfinished comment");
  });
}

const state = page => page.evaluate(() => ({
  project: WaffleNavHost.project().name, tab: WaffleDocViews.isOpen("probe-tab"), dirty: WaffleNavHost.isDirty(),
  note: document.querySelector(".rn-editor")?.textContent.includes("unfinished comment") || false,
  table: document.querySelector("dialog.table-editor[open] textarea")?.value || null
}));

async function switchWith(page, answers, projectChoice) {
  await page.evaluate(answers => { __asked.length = 0; __answers = answers; globalThis.__switch = WaffleNavHost.replaceProject(__other()); }, answers);
  if (projectChoice) {
    const prompt = page.locator("dialog[open]").filter({has: page.getByRole("button", {name: "Don’t save", exact: true})});
    // The keyboard: a click outside the open note would finish it (rich-text-editor.js), which is not under test here.
    await prompt.getByRole("button", {name: projectChoice, exact: true}).press("Space");
  }
  // A switch still waiting reports "waiting" (a prompt that should not be there) instead of hanging the suite.
  return page.evaluate(async () => ({switched: await Promise.race([__switch, new Promise(r => setTimeout(() => r("waiting"), 4000))]), asked: [...__asked]}));
}

module.exports = async function leaveProject(browser) {
  let page = await boot(browser);
  try {
    await arrange(page);
    const kept = {project: "Sensor interface", tab: true, dirty: true, note: true, table: "Typed, not applied"};
    assert.deepEqual(await state(page), kept, "every participant holds unsaved work");
    const order = [PROMPTS.tab, PROMPTS.note, PROMPTS.table];
    // Cancel at each step: the earlier answers are forgotten, the later participants are never asked.
    for (let step = 0; step < order.length; step++) {
      const answers = [...Array(step).fill(true), false];
      const r = await switchWith(page, answers);
      assert.deepEqual(r, {switched: false, asked: order.slice(0, step + 1)}, "cancel at step " + (step + 1));
      assert.deepEqual(await state(page), kept, "cancel at step " + (step + 1) + " keeps the project and all its work");
    }
    // The project's save prompt comes last; its Cancel keeps everything too.
    let r = await switchWith(page, [true, true, true], "Cancel");
    assert.deepEqual(r, {switched: false, asked: order}, "the project's save prompt asks after every other participant");
    assert.deepEqual(await state(page), kept, "Cancel in the save prompt keeps the project and all its work");

    // Edits made while the destination loads ask again, before the commit.
    r = await page.evaluate(async () => {
      __asked.length = 0; __answers = [true, true, true];
      const loading = WaffleNavHost.replaceProject(__other(), {force: true});
      // The note changes after its Discard: that answer no longer holds.
      while (__asked.length < 3) await null;
      document.querySelector(".rn-editor").firstElementChild.append(" and more");
      __answers = [false];
      return {switched: await loading, asked: [...__asked]};
    });
    assert.deepEqual(r, {switched: false, asked: [...order, PROMPTS.note]},
      "a note edited during the load asks again; the unchanged tab and table keep their answers");
    // force settles only the project's own prompt: the tab, the note and the table still ask.
    r = await page.evaluate(async () => {
      __asked.length = 0; __answers = [true, true, false];
      return {switched: await WaffleNavHost.replaceProject(__other(), {force: true}), asked: [...__asked]};
    });
    assert.deepEqual(r, {switched: false, asked: order}, "a forced switch still asks every holder of unsaved input");
    // An edit to the project during the load makes the save prompt ask again (it was clean when asked).
    r = await page.evaluate(async () => {
      for (const id of ["probe-tab"]) WaffleDocViews.close(id);
      WaffleRichTextEditor.close(false); document.querySelector("dialog.table-editor[open]")?.close();
      const h = WaffleNavHost, p = JSON.parse(JSON.stringify(h.project()));
      await h.replaceProject(p, {force: true, dirty: false});
      __asked.length = 0;
      globalThis.__switch = h.replaceProject(__other());
      h.edit(() => { h.doc().name += " (edited while loading)"; }, "Rename sheet");
      return {dirty: h.isDirty()};
    });
    assert.deepEqual(r, {dirty: true});
    await page.locator("dialog[open]").getByRole("button", {name: "Cancel", exact: true}).press("Space");
    r = await page.evaluate(async () => ({switched: await __switch, name: WaffleNavHost.doc().name, project: WaffleNavHost.project().name}));
    assert.equal(r.switched, false, "a project edited while the destination loaded asks to save before it goes");
    assert.ok(r.name.endsWith("(edited while loading)") && r.project === "Sensor interface");
    // An answer to the open prompt cannot discard an edit that arrived after the question.
    await page.evaluate(() => { globalThis.__switch = WaffleNavHost.replaceProject(__other()); });
    const question = page.locator("dialog.close-project-dialog[open]");
    await question.waitFor();
    await page.evaluate(() => {
      const h = WaffleNavHost;
      h.edit(() => { h.doc().name = "Late edit"; }, "Rename sheet");
    });
    await question.getByRole("button", {name: "Don’t save", exact: true}).click();
    await question.getByRole("button", {name: "Cancel", exact: true}).click();
    assert.deepEqual(await page.evaluate(async () => [await __switch, WaffleNavHost.doc().name]), [false, "Late edit"]);
    // Accepting every prompt switches, and the tab and the editors close with the old project.
    r = await switchWith(page, [], "Don’t save");
    assert.deepEqual(r, {switched: true, asked: []});
    assert.equal(await page.evaluate(() => WaffleNavHost.project().name), "Other project");
    assert.deepEqual(page.errors, []);
    await page.close();

    // A foreign import's Discard deletes its recovery copy only at the commit: a cancel after it keeps the copy.
    page = await boot(browser);
    await page.evaluate(text => { globalThis.__opening = WaffleNavHost.openFiles([new File([text], "Leave.kicad_pcb")]); }, kicad);
    await page.getByRole("button", {name: "Open here", exact: true}).click();
    const recovery = await page.evaluate(async () => {
      const h = WaffleNavHost;
      if (!await __opening) throw Error("The KiCad fixture did not open");
      const id = h.importSession()?.id, heads = async () => (await WaffleFolderDrafts.storage.list("foreign-import-v1")).map(r => r.writer);
      await WaffleLazy.need("WaffleDocViews");
      // A tab that lets the close go once, then has new work when the close re-checks before its commit.
      let calls = 0;
      WaffleDocViews.open("probe-late", {title: "Late", mount() {}, mayDiscard: () => ++calls === 1});
      WaffleDocViews.showCanvas();
      const before = await heads();
      globalThis.__closing = h.act("close-project");
      return {id, before, needsReview: WaffleForeignDrafts.needsReview(h)};
    });
    assert.ok(recovery.id && recovery.needsReview && recovery.before.includes(recovery.id), "the import has a recovery copy");
    await page.locator("dialog.foreign-import-close [data-choice=discard]").click();
    const cancelled = await page.evaluate(async id => {
      await new Promise(r => setTimeout(r, 300));
      const heads = (await WaffleFolderDrafts.storage.list("foreign-import-v1")).map(r => r.writer);
      return {starter: WaffleNavHost.isStarter(), session: WaffleNavHost.importSession()?.id, kept: heads.includes(id)};
    }, recovery.id);
    assert.deepEqual(cancelled, {starter: false, session: recovery.id, kept: true}, "Discard then a cancel keeps the project and its recovery copy");
    // Discard with nothing else holding the close: the copy goes once the project has left,
    // and the window returns to the remaining open project ("Sensor interface").
    await page.evaluate(() => { WaffleDocViews.close("probe-late"); globalThis.__closing = WaffleNavHost.act("close-project"); });
    await page.locator("dialog.foreign-import-close [data-choice=discard]").click();
    await page.waitForFunction(() => WaffleNavHost.project().name === "Sensor interface" && !WaffleNavHost.importSession());
    await waitUntil(page, async id => !(await WaffleFolderDrafts.storage.list("foreign-import-v1")).some(r => r.writer === id), recovery.id);
    assert.deepEqual(page.errors, []);
    await page.close();

    // A background repour while the close re-checks is not an edit: the import's review is not asked again.
    page = await boot(browser);
    await page.evaluate(text => { globalThis.__opening = WaffleNavHost.openFiles([new File([text], "Repour.kicad_pcb")]); }, kicad);
    await page.getByRole("button", {name: "Open here", exact: true}).click();
    await page.evaluate(async () => {
      const h = WaffleNavHost;
      if (!await __opening) throw Error("The KiCad fixture did not open");
      await WaffleLazy.need("WaffleDocViews");
      let calls = 0;
      WaffleDocViews.open("probe-repour", {title: "Repour", mount() {},
        mayDiscard: () => { if (++calls === 2) h.derive(() => {}, {source: "pours"}); return true; }});
      WaffleDocViews.showCanvas();
      globalThis.__closing = h.act("close-project");
    });
    await page.locator("dialog.foreign-import-close [data-choice=discard]").click();
    await page.waitForFunction(() => WaffleNavHost.project().name === "Sensor interface" || document.querySelector("dialog.foreign-import-close[open]"));
    assert.equal(await page.evaluate(() => WaffleNavHost.project().name === "Sensor interface" && !WaffleNavHost.importSession()), true, "a repour does not ask the import's review again");
    assert.deepEqual(page.errors, []);
    await page.close();

    // A forced replace asks nobody about the project, so an edit made while the destination loads stops it.
    page = await boot(browser);
    const forced = await page.evaluate(async () => {
      const h = WaffleNavHost, L = WaffleLazy, need = L.need, renderers = L.boardRenderers;
      L.boardRenderers = () => ["WaffleKeymap"];
      L.need = (...a) => new Promise(r => setTimeout(r, 300)).then(() => need.apply(L, a));
      try {
        const doc = h.doc(), replacing = h.replaceProject(__other(), {force: true});
        h.edit(() => { doc.name = "Edited while loading"; }, "Rename");
        return {replaced: await replacing, project: h.project().name, kept: h.project().documents.some(d => d.name === "Edited while loading")};
      } finally { L.need = need; L.boardRenderers = renderers; }
    });
    assert.deepEqual(forced, {replaced: false, project: "Sensor interface", kept: true}, "a forced replace stops on an edit made while it loads");

    // New Project opens alongside the current project (no save prompt), and still switches away only
    // once its fab preset has loaded: a tab edited meanwhile is asked again, and its Cancel keeps
    // the current project and the tab.
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleDocViews", "WaffleStartPage"]);
      const tab = globalThis.__fabTab = {draft: "first", discarded: null};
      WaffleDocViews.open("probe-fab", {title: "Fab", mount() {},
        mayDiscard: () => { if (tab.discarded === tab.draft) return true; if (!confirm(__PROMPTS.tab)) return false; tab.discarded = tab.draft; return true; },
        keep: () => { tab.discarded = null; }});
      WaffleDocViews.showCanvas();
      await WafflePrefs.set("start.fabPreset", "probe");
      const S = WaffleStartPage;
      globalThis.WaffleStartPage = {...S, withFab: () => new Promise(r => setTimeout(() => { __fabTab.draft = "second"; r(null); }, 300))};
      WaffleNavHost.markUnsaved(); WaffleNavHost.saveProject = () => true;
      __answers.push(true, false);
      WaffleNavHost.act("new");
    });
    const name = page.getByRole("dialog", {name: "New project", exact: true});
    await name.getByRole("button", {name: "Create", exact: true}).click();
    await page.waitForFunction(() => __asked.length >= 2 || WaffleNavHost.project().name !== "Sensor interface");
    await page.waitForTimeout(100);
    const fab = await page.evaluate(() => ({asked: __asked.length, project: WaffleNavHost.project().name, tab: WaffleDocViews.isOpen?.("probe-fab") ?? !!document.querySelector("[data-doc-view=probe-fab]")}));
    assert.deepEqual(fab, {asked: 2, project: "Sensor interface", tab: true}, "an edit during the fab load is asked again before New Project switches away");
    assert.deepEqual(page.errors, []);
    console.log("PASS leave project: ordered prompts, cancel at each step, edits during load, force asks the work holders, recovery copy kept on cancel");
  } finally { await page.close(); }
};

if (require.main === module) (async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ?
    {executablePath: process.env.CHROME} : {channel: "chrome"});
  try { await module.exports(browser); } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
