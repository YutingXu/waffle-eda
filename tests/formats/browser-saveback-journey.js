"use strict";

// What a person sees when they edit an imported board in place and save it back.
// Drives the real app in Chromium: Open from Welcome, pointer drags on the canvas, the first
// Save sheet, File › Export › Export Design and the browser's own download. The harness supplies
// only the user's picker selections (Chromium's real file handles, in OPFS) and frames the view.
//   KiCad:  open demo.kicad_pcb, drag a footprint and a via, Save › Export to KiCad, reopen the file.
//   Altium: open the edit flow's PcbDoc, a locked footprint refuses to move, slide a via and write
//           the Altium source copy, then an edit the copy refuses (WRITER_REFUSALS in
//           tests/e2e/edit-flow.py, read at run time): it must be shown, name its reason, keep the
//           edit and write nothing. When the copy accepts every candidate the test fails and asks
//           for a new candidate edit.
const assert = require("node:assert/strict"), fs = require("node:fs/promises"), path = require("node:path");
const {createStaticServer} = require("../support/browser-app-server.cjs");
const {openDocument} = require("../support/open-document.cjs");
const kicadOracle = require("../e2e/kicad-oracle.cjs"), altiumOracle = require("../e2e/altium-oracle.cjs");
require("../../app/shared/parsers/sexpr.js");

const ROOT = path.resolve(__dirname, "../..");
const KICAD = path.join(ROOT, "tests/fixtures/import/demo.kicad_pcb");
const ALTIUM = path.join(ROOT, "tests/fixtures/altium/pidp11-io-expander/PiDP11IOExpander.PcbDoc");

const quote = text => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// The binary Altium writer's refusals, as the edit flow lists them (WRITER_REFUSALS in
// tests/e2e/edit-flow.py): every string literal in its definition, and every module-level string
// constant it names. Returns an Error instead of throwing, so only the refusal step depends on it.
const EDIT_FLOW = path.join(ROOT, "tests/e2e/edit-flow.py");
async function writerRefusals() {
  let py;
  try { py = await fs.readFile(EDIT_FLOW, "utf8"); }
  catch (error) { return Error("Cannot read the writer refusals: " + EDIT_FLOW + " (" + error.code + "). Point EDIT_FLOW in this test at the file that defines WRITER_REFUSALS."); }
  const named = {};
  for (const [, name, , text] of py.matchAll(/^([A-Za-z_]\w*)\s*=\s*(["'])(.*?)\2\s*(?:#.*)?$/gm)) named[name] = text;
  // The definition runs from "WRITER_REFUSALS =" to the next line that starts a new statement.
  const at = py.search(/^WRITER_REFUSALS\s*=/m), lines = at < 0 ? [] : py.slice(at).split("\n"), body = lines.slice(0, 1);
  for (const line of lines.slice(1)) { if (/^\S/.test(line)) break; body.push(line); }
  const parts = [...body.join("\n").replace(/^WRITER_REFUSALS\s*=/, "").matchAll(/"([^"]*)"|'([^']*)'|\b([A-Za-z_]\w*)\b/g)]
    .map(([, double, single, name]) => double ?? single ?? named[name]).filter(text => text && text !== "|");
  if (!parts.length) return Error("Cannot read the writer refusals: no WRITER_REFUSALS strings found in " + EDIT_FLOW + ". Update writerRefusals() in this test to its new form.");
  return new RegExp(parts.map(quote).join("|"));
}
// The copy's own wording for a removed object (source-copy.js), which WRITER_REFUSALS does not list
// because the edit flow never deletes (report gap 8). Remove it once edit-flow.py lists it.
const UNLISTED_REFUSALS = ["has no unique retained record"];
// A review that raced the live repour, not a refusal.
const RACED = /design changed/i;

module.exports = async function saveBackJourney(browser, {screenshotDir} = {}) {
  const listed = await writerRefusals();
  const app = createStaticServer({
    base: ROOT, roots: [path.join(ROOT, "app"), path.join(ROOT, "extensions")], body: "buffer",
    mime: {".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css",
      ".wasm": "application/wasm", ".svg": "image/svg+xml", ".json": "application/json"},
  });
  await new Promise(resolve => app.listen(0, "127.0.0.1", resolve));
  const url = "http://127.0.0.1:" + app.address().port + "/app/index.html";
  // Each opened design gets its own profile, so a closed import's draft never offers recovery to the next.
  const contexts = [];
  async function shot(page, name) {
    if (!screenshotDir) return;
    // Let dialogs finish opening so the picture shows what the person reads.
    await page.waitForFunction(() => document.getAnimations().every(a => a.playState !== "running" || a.effect?.getTiming().iterations === Infinity),
      null, {timeout: 3000}).catch(() => {});
    await page.screenshot({path: path.join(screenshotDir, "saveback-" + name + ".png")});
  }
  async function open(source) {
    const context = await browser.newContext({viewport: {width: 1440, height: 1000}, acceptDownloads: true});
    contexts.push(context);
    const page = await context.newPage(), errors = [], downloads = [];
    page.setDefaultTimeout(20000);
    page.on("pageerror", error => errors.push(error.message));
    page.on("download", download => downloads.push(download));
    await page.addInitScript(() => {
      async function entry(file) {
        let root = await navigator.storage.getDirectory();
        const folders = file.split("/"), name = folders.pop();
        for (const folder of folders) root = await root.getDirectoryHandle(folder, {create: true});
        return root.getFileHandle(name, {create: true});
      }
      window.saveback = {
        entry, picks: [], saves: [],
        async write(file, b64) {
          const stream = await (await entry(file)).createWritable();
          await stream.write(Uint8Array.from(atob(b64), ch => ch.charCodeAt(0)));
          await stream.close();
        },
        async read(file) { return Array.from(new Uint8Array(await (await (await entry(file)).getFile()).arrayBuffer())); },
      };
      window.showOpenFilePicker = async () => Promise.all(saveback.picks.map(entry));
      window.showSaveFilePicker = async options => {
        saveback.saves.push(options?.suggestedName);
        return entry("saved/" + options?.suggestedName);
      };
    });
    await page.goto(url);
    await page.evaluate(({file, bytes}) => { saveback.picks = [file]; return saveback.write(file, bytes); },
      {file: "source/" + source.name, bytes: source.bytes.toString("base64")});
    await page.locator("dialog.sp-dialog[open]").getByRole("button", {name: "Open…", exact: true}).click();
    await page.waitForFunction(() => globalThis.WaffleNavHost?.importSession()?.state === "unsaved", null, {timeout: 60000});
    // Import opens on its Import Report alone; the person opens the board from the Projects panel.
    await openDocument(page, {kind: "pcb"});
    await page.waitForFunction(() => WaffleNavHost.doc()?.kind === "pcb");
    return {page, errors, downloads};
  }
  const screen = (page, at) => page.evaluate(at => {
    const h = WaffleNavHost, box = h.canvas().getBoundingClientRect(), [x, y] = h.view().worldToScreen(at);
    return [box.left + x, box.top + y];
  }, at);
  async function drag(page, from, to) {
    await page.mouse.move(...await screen(page, from));
    await page.mouse.down();
    const end = await screen(page, to);
    await page.mouse.move(end[0], end[1], {steps: 8});
    await page.mouse.up();
    await page.waitForFunction(() => !WaffleNavHost.editInProgress(), null, {timeout: 15000});
  }
  // The harness frames the view on the object the person is about to drag.
  const frame = (page, at, scale) => page.evaluate(({at, scale}) => {
    const h = WaffleNavHost;
    h.view().restoreCamera({...h.view().camera(), cx: at[0], cy: at[1], scale});
    h.redraw();
  }, {at, scale});
  const item = (page, id) => page.evaluate(id => {
    const i = WaffleNavHost.doc().items.find(i => i.id === id);
    return i && {x: i.x, y: i.y, angle: i.angle || 0, layer: i.layer, locked: i.locked === true};
  }, id);
  // Wait until the board is still: no live repour queued or running, and the revision unchanged for
  // a quiet window. A drag is followed by the repour's own commit about 150 ms later; a review that
  // starts before it ends with "The design changed during review".
  async function settle(page, label) {
    await page.waitForFunction(() => {
      const busy = !!globalThis.WafflePolygonPour?.live.busy, revision = WaffleNavHost.revision(), now = performance.now();
      const last = window.savebackSettle;
      if (busy || !last || last.revision !== revision) { window.savebackSettle = {revision, since: now}; return false; }
      return now - last.since >= 400;
    }, null, {timeout: 30000, polling: 50}).catch(error => {
      throw Error("The board never settled after " + label + ": the live repour stayed busy or the revision kept changing. " + error.message);
    });
  }
  // The DRC marker a press at a board point would land on, once Online DRC has answered for this
  // revision. A current marker takes the press (drc-view.js opens the Violation inspector) and the
  // copper under it stays where it is, so the person can only drag what no marker covers.
  async function markerUnder(page, at, label) {
    await page.waitForFunction(() => !globalThis.WaffleDRCView?.enabled() || WaffleDRCView.status() === null, null, {timeout: 30000}).catch(error => {
      throw Error("Online DRC never answered after " + label + ". " + error.message);
    });
    const [x, y] = await screen(page, at);
    return page.evaluate(({x, y}) => {
      const h = WaffleNavHost, v = globalThis.WaffleDRCView?.markerAt(h.panes().find(p => p.active), x, y);
      return v ? {type: v.type, at: v.at} : null;
    }, {x, y});
  }
  // Every file the page has written: browser downloads and save-picker writes.
  const writes = async (page, downloads) => downloads.length + (await page.evaluate(() => saveback.saves.length));
  const status = page => page.locator("#status").innerText();
  const unsavedShown = page => page.locator("#unsaved").isVisible();
  const near = (a, b, tolerance = 1e-4) => Math.abs(a - b) <= tolerance;

  async function exportDesign(page, format) {
    await page.locator('details[data-menu="file"] > summary').click();
    await page.locator("#sub-file-export > .submenu-trigger").hover();
    await page.locator('[data-action="export"]').click();
    const dialog = page.getByRole("dialog", {name: "Export Design", exact: true});
    await dialog.waitFor();
    // The retained source format loads with the import reports.
    await page.waitForFunction(() => [...document.querySelectorAll('dialog[open] [aria-label="Format"] option')].length > 0);
    await dialog.getByLabel("Format", {exact: true}).selectOption(format);
    return dialog;
  }
  // Choose the original and wait until the review settles: a summary with Export enabled, or a status line.
  async function reviewCopy(page, dialog) {
    const choosing = page.waitForEvent("filechooser");
    await dialog.getByRole("button", {name: "Choose original…", exact: true}).click();
    await (await choosing).setFiles(ALTIUM);
    await page.waitForFunction(() => {
      const d = [...document.querySelectorAll("dialog[open]")].find(d => d.querySelector("h2")?.textContent === "Export Design");
      const line = d?.querySelector('[role="status"]')?.textContent || "";
      const write = [...d?.querySelectorAll("button") || []].find(b => b.textContent === "Export");
      return line && !/^(Reading original|Checking native records)…$/.test(line) || write && !write.disabled;
    }, null, {timeout: 60000});
    return {status: await dialog.getByRole("status").isVisible() ? await dialog.getByRole("status").innerText() : "", text: await dialog.innerText(),
      content: await dialog.textContent(), enabled: await dialog.getByRole("button", {name: "Export", exact: true}).isEnabled()};
  }

  try {
    // ---------------- KiCad: edit in place and save back as KiCad ----------------
    const original = await fs.readFile(KICAD);
    const kicad = await open({name: "demo.kicad_pcb", bytes: original});
    const k = kicad.page;
    assert.match(await k.locator(".import-save-hint").innerText(), /Imported from KiCad/);
    const placed = await k.evaluate(() => {
      const d = WaffleNavHost.doc(), part = d.items.find(i => i.kind === "part" && i.ref === "R1");
      const via = d.items.filter(i => i.kind === "via" && i.net).sort((a, b) => a.x - b.x || a.y - b.y)[0];
      return {part: {id: part.id, x: part.x, y: part.y}, via: {id: via.id, x: via.x, y: via.y}};
    });
    await frame(k, [25, 20], 24);
    const copper = () => k.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "track")
      .map(t => ({id: t.id, net: t.net || "", layer: t.layer, points: t.points.map(p => [p[0], p[1]])})));
    const tracksBefore = await copper();
    assert.equal(await k.evaluate(() => !!globalThis.WaffleRouter), false, "the router is cold before the first drag");
    await drag(k, [placed.part.x, placed.part.y], [placed.part.x + 2.5, placed.part.y]);
    const r1 = await item(k, placed.part.id);
    assert.deepEqual(await k.evaluate(() => WaffleNavHost.selection()), [placed.part.id], "the drag selects R1");
    assert.ok(near(r1.x, placed.part.x + 2.5, .3) && near(r1.y, placed.part.y, .3), "R1 follows the pointer: " + JSON.stringify(r1));
    assert.equal(await k.evaluate(() => !!globalThis.WaffleRouter), true, "the first cold drag loads the lazy router");
    const tracksAfterR1 = await copper();
    assert.notDeepEqual(tracksAfterR1, tracksBefore, "tracks follow the first cold drag of R1");
    const r1Pad1 = await k.evaluate(id => {
      const d = WaffleNavHost.doc(), p = d.items.find(i => i.id === id), def = WaffleNavHost.defs().get(p.def);
      return Waffle.pins(p, def, "pcb").find(pin => pin.number === "1").at;
    }, placed.part.id);
    assert.ok(tracksAfterR1.some(t => t.net === "SIG" && t.layer === "Top" &&
      [t.points[0], t.points.at(-1)].some(pt => near(pt[0], r1Pad1[0], 1e-3) && near(pt[1], r1Pad1[1], 1e-3))),
      "the Top SIG track follows R1 pad 1 to " + JSON.stringify(r1Pad1));
    // The imported zone fill sits too close to this via, so Online DRC puts a pour-clearance marker on
    // it until the repour that follows R1's move refills the zone. The person drags the via once that
    // marker is gone; a press while it is shown opens the Violation inspector instead.
    await settle(k, "the drag of R1");
    assert.equal(await markerUnder(k, [placed.via.x, placed.via.y], "the repour"), null, "the repour clears the DRC marker on the via");
    await drag(k, [placed.via.x, placed.via.y], [placed.via.x + 1, placed.via.y]);
    const via = await item(k, placed.via.id);
    assert.ok(near(via.x, placed.via.x + 1, .3) && near(via.y, placed.via.y, .3), "the via follows the pointer: " + JSON.stringify(via));
    const tracksAfterVia = await copper();
    assert.notDeepEqual(tracksAfterVia, tracksAfterR1, "tracks follow the drag of the via");
    assert.ok(tracksAfterVia.some(t => t.net === "SIG" && t.layer !== "Top" &&
      [t.points[0], t.points.at(-1)].some(pt => near(pt[0], via.x, 1e-3) && near(pt[1], via.y, 1e-3))),
      "the inner SIG track follows the moved via to " + JSON.stringify([via.x, via.y]));
    assert.deepEqual(tracksAfterVia.filter(t => t.net === "VCC"), tracksBefore.filter(t => t.net === "VCC"),
      "unattached VCC track stays untouched");
    assert.equal(await unsavedShown(k), true, "the status bar shows Unsaved");
    assert.match(await k.title(), /^• /);
    await shot(k, "kicad-edited");
    await settle(k, "the KiCad drags");
    const edited = await k.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "part" || i.kind === "via")
      .map(i => i.kind === "part" ? {kind: "part", ref: i.ref, x: i.x, y: i.y} : {kind: "via", x: i.x, y: i.y, net: i.net}));

    // Save: the first Save of an import asks where to; Export to KiCad reviews what is kept.
    await k.getByRole("button", {name: "Save", exact: true}).click();
    const first = k.locator("dialog.import-save-sheet").filter({has: k.locator("h2", {hasText: /as a Waffle project/})});
    await first.getByRole("button", {name: "Export to KiCad…", exact: true}).click();
    const review = k.locator("dialog.import-save-sheet").filter({has: k.locator("h2", {hasText: /^Export/})});
    await review.waitFor();
    const reviewed = await review.innerText();
    console.log("NOTE KiCad save-back review: " + reviewed.replace(/\s*\n\s*/g, " · "));
    await shot(k, "kicad-review");
    await review.locator("button.is-primary").click();
    await k.waitForFunction(() => WaffleNavHost.importSession()?.state === "exported" && !WaffleNavHost.isDirty());
    const [savedName] = await k.evaluate(() => saveback.saves);
    assert.match(await status(k), new RegExp("Exported " + savedName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(await unsavedShown(k), false, "the saved design no longer shows Unsaved");
    assert.doesNotMatch(await k.title(), /^• /);
    // Clean-history Save guard (Gap 5 / habit Cmd+S): hitting Save when clean immediately shows "No unsaved changes".
    await k.getByRole("button", {name: "Save", exact: true}).click();
    assert.equal(await status(k), "No unsaved changes");
    assert.equal((await k.evaluate(() => saveback.saves.length)), 1, "clean Save writes no duplicate file");
    await shot(k, "kicad-saved");
    const written = Buffer.from(await k.evaluate(name => saveback.read("saved/" + name), savedName));
    // Single-board KiCad import saves directly as .kicad_pcb (Gap 2).
    assert.match(savedName, /\.kicad_pcb$/i, "Save › Export to KiCad writes .kicad_pcb directly: " + savedName);
    // The board the person opened (the picker's file, not the vendored copy) is never written.
    assert.deepEqual(Buffer.from(await k.evaluate(() => saveback.read("source/demo.kicad_pcb"))), original,
      "Save › Export to KiCad left the opened board untouched");
    // Independent reader: the file carries both edits.
    const oracle = kicadOracle.readBoard(written.toString("utf8"));
    const r1Out = oracle.footprints.find(f => f.ref === "R1");
    assert.ok(near(r1Out.x, r1.x) && near(r1Out.y, r1.y), "the KiCad file places R1 where it was dropped");
    assert.ok(oracle.vias.some(v => near(v.at[0], via.x) && near(v.at[1], via.y)), "the KiCad file holds the slid via");
    // The person opens the saved board again: it reads as the edited model.
    const again = await open({name: "demo.kicad_pcb", bytes: written});
    const reread = await again.page.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "part" || i.kind === "via")
      .map(i => i.kind === "part" ? {kind: "part", ref: i.ref, x: i.x, y: i.y} : {kind: "via", x: i.x, y: i.y, net: i.net}));
    const key = o => o.kind + (o.ref || o.net) + o.x.toFixed(4) + o.y.toFixed(4);
    assert.deepEqual(reread.map(key).sort(), edited.map(key).sort(), "the saved board reopens as the edited board");
    assert.deepEqual([...kicad.errors, ...again.errors], []);
    await again.page.context().close();
    console.log("PASS KiCad save-back: pointer drags of R1 and a via, Save › Export to KiCad clears Unsaved, the file reopens as the edited board");

    // ---------------- Altium: locks, the source copy and its refusals ----------------
    const altiumBytes = await fs.readFile(ALTIUM);
    const altium = await open({name: path.basename(ALTIUM), bytes: altiumBytes});
    const a = altium.page;
    assert.match(await a.locator(".import-save-hint").innerText(), /Imported from Altium/);
    const board = await a.evaluate(() => {
      const d = WaffleNavHost.doc(), part = d.items.find(i => i.kind === "part" && i.ref === "U2");
      const vias = d.items.filter(i => i.kind === "via" && i.net && i.locked !== true).sort((a, b) => a.x - b.x || a.y - b.y);
      // Pick an unlocked via without attached tracks so drag-reroute does not turn a 2-endpoint
      // native Altium track into a multi-point polyline, which the binary patcher refuses.
      const via = vias.find(v => !d.items.some(t => t.kind === "track" && t.net === v.net &&
        t.points.some(p => Math.hypot(p[0] - v.x, p[1] - v.y) < 0.01))) || vias[0];
      const spare = vias.find(v => v !== via);
      return {part: {id: part.id, x: part.x, y: part.y, angle: part.angle || 0, layer: part.layer, locked: part.locked === true}, via: {id: via.id, x: via.x, y: via.y},
        spare: {id: spare.id, x: spare.x, y: spare.y}};
    });
    assert.equal(board.part.locked, true, "U2 keeps its Altium lock");

    // A locked footprint silently refuses the drag with an on-canvas padlock cue and status hint (Gap 6).
    await frame(a, [board.part.x, board.part.y], 40);
    const revision = await a.evaluate(() => WaffleNavHost.revision());
    await drag(a, [board.part.x, board.part.y], [board.part.x + 1, board.part.y]);
    assert.equal(await a.getByRole("dialog", {name: "Locked objects"}).count(), 0, "no Locked objects modal dialog opens");
    await a.locator(".pcb-lock-cue").waitFor();
    assert.match(await status(a), /U2 is locked — unlock in Inspector/);
    await shot(a, "altium-locked");
    assert.deepEqual(await item(a, board.part.id), {x: board.part.x, y: board.part.y, angle: board.part.angle, layer: board.part.layer, locked: true},
      "Refusal leaves U2 where, how and as locked as it was imported");
    assert.equal(await a.evaluate(() => WaffleNavHost.revision()), revision, "the refused drag changes nothing");

    // Slide an unlocked via; the Altium source copy holds it.
    await frame(a, [board.via.x, board.via.y], 40);
    await drag(a, [board.via.x, board.via.y], [board.via.x + .5, board.via.y]);
    const slid = await item(a, board.via.id);
    assert.ok(near(slid.x, board.via.x + .5, .3) && near(slid.y, board.via.y, .3), "the via follows the pointer: " + JSON.stringify(slid));
    await settle(a, "the via slide");
    let dialog = await exportDesign(a, "altium");
    const accepted = await reviewCopy(a, dialog);
    assert.doesNotMatch(accepted.status, RACED, "the review raced the live repour: " + accepted.status);
    assert.equal(accepted.enabled, true, "the copy accepts a slid via: " + accepted.text);
    assert.match(accepted.text, /edited fields? · /);
    // Gap 7: human-readable object names in main summary; raw source record keys inside collapsed <details>.
    assert.match(accepted.text, /Via/);
    assert.doesNotMatch(accepted.text, /vias6\/data#\d+/);
    assert.match(accepted.content, /vias6\/data#\d+/);
    await shot(a, "altium-copy-review");
    const before = await writes(a, altium.downloads), downloading = a.waitForEvent("download");
    await dialog.getByRole("button", {name: "Export", exact: true}).click();
    const copy = await downloading;
    assert.equal(await copy.failure(), null);
    assert.notEqual(copy.suggestedFilename().toLowerCase(), path.basename(ALTIUM).toLowerCase(), "the copy never takes the original's name");
    assert.match(copy.suggestedFilename(), /\.PcbDoc$/);
    await dialog.waitFor({state: "hidden"});
    assert.match(await status(a), new RegExp("Exported " + copy.suggestedFilename().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    // Browser <a download> is a one-way download, not a durable save: Unsaved and import-save-hint stay visible.
    assert.equal(await unsavedShown(a), true, "browser download keeps Unsaved");
    assert.equal(await a.evaluate(() => WaffleNavHost.importSession()?.state), "unsaved");
    assert.equal(await a.locator(".import-save-hint").isVisible(), true);
    await shot(a, "altium-copied");
    const copied = altiumOracle.readBoard(new Uint8Array(await fs.readFile(await copy.path())));
    const source = altiumOracle.readBoard(new Uint8Array(altiumBytes));
    assert.ok(copied.vias.some(v => near(v.x, slid.x, 1e-3) && near(-v.y, slid.y, 1e-3)), "the copy holds the slid via");
    assert.ok(!copied.vias.some(v => near(v.x, board.via.x, 1e-3) && near(-v.y, board.via.y, 1e-3)), "the via left its old place");
    assert.deepEqual(copied.components, source.components, "the copy keeps every component as it was");
    assert.equal(await writes(a, altium.downloads), before + 1, "the copy is written once");

    // Unlock U2 explicitly (verifying singular unlock grammar) and move it, then exercise refusals + isolation.
    const candidates = [
      {name: "unlock and move U2", async run() {
        await frame(a, [board.part.x, board.part.y], 40);
        await a.mouse.click(...await screen(a, [board.part.x, board.part.y]));
        await a.waitForFunction(id => WaffleNavHost.selection().includes(id), board.part.id);
        await a.evaluate(() => WaffleNavHost.act("unlock"));
        assert.equal((await item(a, board.part.id)).locked, false, "U2 is unlocked");
        assert.equal(await status(a), "1 object unlocked.");
        await shot(a, "altium-unlocked");
        // With cold drag-reroute enabled, dragging attached U2 turns 2-endpoint native tracks into multi-point polylines,
        // which the binary patcher refuses; off-mode stretches pad endpoints while keeping 2-endpoint native tracks.
        await a.evaluate(() => WaffleNavHost.act("drag-reroute-toggle"));
        try {
          await drag(a, [board.part.x, board.part.y], [board.part.x + 1, board.part.y]);
        } finally {
          await a.evaluate(() => WaffleNavHost.act("drag-reroute-toggle"));
        }
        const moved = await item(a, board.part.id);
        assert.ok(near(moved.x, board.part.x + 1, .3), "U2 follows the pointer once unlocked: " + JSON.stringify(moved));
      },
      // Against the imported U2: still unlocked and about 1 mm from where Altium placed it.
      async kept() {
        const now = await item(a, board.part.id);
        assert.ok(now.locked === false && near(now.x, board.part.x + 1, .3), "the unlocked, moved U2 survives the refusal: " + JSON.stringify(now));
        return now;
      }},
      {name: "rotate U2", async run() {
        const turned = await item(a, board.part.id);
        await frame(a, [turned.x, turned.y], 40);
        await a.mouse.click(...await screen(a, [turned.x, turned.y]));
        await a.waitForFunction(id => WaffleNavHost.selection().includes(id), board.part.id);
        await a.keyboard.press("Space");
        await a.waitForFunction(({id, angle}) => (WaffleNavHost.doc().items.find(i => i.id === id).angle || 0) !== angle,
          {id: board.part.id, angle: turned.angle});
      },
      async kept() {
        const now = await item(a, board.part.id);
        assert.notEqual(now.angle, board.part.angle, "the rotated U2 survives the refusal");
        return now;
      }},
      // (Not the slid via: its new clearance problem marker takes the click.)
      {name: "delete a via", async run() {
        await frame(a, [board.spare.x, board.spare.y], 40);
        await a.mouse.click(...await screen(a, [board.spare.x, board.spare.y]));
        await a.waitForFunction(id => WaffleNavHost.selection().includes(id), board.spare.id);
        await a.keyboard.press("Delete");
        await a.waitForFunction(id => !WaffleNavHost.doc().items.some(i => i.id === id), board.spare.id);
      },
      async kept() {
        assert.equal(await a.evaluate(id => WaffleNavHost.doc().items.some(i => i.id === id), board.spare.id), false, "the deleted via stays deleted");
        return null;
      }},
      {name: "flip U2", async run() {
        const now = await item(a, board.part.id);
        await frame(a, [now.x, now.y], 40);
        await a.mouse.click(...await screen(a, [now.x, now.y]));
        await a.waitForFunction(id => WaffleNavHost.selection().includes(id), board.part.id);
        await a.locator('details[data-menu="edit"] > summary').click();
        await a.locator('[data-action="flip-side"]').click();
        await a.waitForFunction(({id, layer}) => WaffleNavHost.doc().items.find(i => i.id === id)?.layer !== layer,
          {id: board.part.id, layer: now.layer});
      },
      async kept() {
        const now = await item(a, board.part.id);
        assert.notEqual(now.layer, board.part.layer, "the flipped U2 stays on the other side: " + JSON.stringify(now));
        return now;
      }},
      {name: "duplicate U2", async run() {
        const parts = await a.evaluate(() => WaffleNavHost.doc().items.filter(i => i.kind === "part").length);
        const now = await item(a, board.part.id);
        await frame(a, [now.x + 1, now.y + 1], 40);
        if (!await a.evaluate(id => WaffleNavHost.selection().includes(id), board.part.id)) {
          await a.mouse.click(...await screen(a, [now.x, now.y]));
          await a.waitForFunction(id => WaffleNavHost.selection().includes(id), board.part.id);
        }
        await a.locator('details[data-menu="edit"] > summary').click();
        await a.locator('[data-action="duplicate"]').click();
        await a.waitForFunction(() => /Click to place/.test(document.body.innerText));
        const pt = await screen(a, [now.x + 2, now.y + 2]);
        await a.mouse.move(...pt);
        await a.mouse.click(...pt);
        await a.waitForFunction(n => WaffleNavHost.doc().items.filter(i => i.kind === "part").length > n, parts);
      },
      async kept() {
        const now = await item(a, board.part.id);
        assert.notEqual(now.layer, board.part.layer, "the flipped U2 stays on the other side: " + JSON.stringify(now));
        return now;
      }},
      // #322 taught the copy to write added footprints and any rotation; a footprint's other fields still
      // need Altium (pcb-patch.js: "Only X/Y translation, rotation, board-side flips and pin-net edits").
      {name: "change U2's comment", async run() {
        // (Selected by id: the duplicate placed beside U2 overlaps it on the canvas.)
        await a.evaluate(id => { WaffleNavHost.select([id]); WaffleWorkbench.revealPanel("properties"); WaffleNavHost.flushChrome(); }, board.part.id);
        const comment = a.locator("#inspector").getByLabel("Comment", {exact: true});
        await comment.fill("Edited in Waffle");
        await comment.press("Enter");
        await a.waitForFunction(id => WaffleNavHost.doc().items.find(i => i.id === id)?.value === "Edited in Waffle", board.part.id);
      },
      async kept() {
        const now = await item(a, board.part.id);
        assert.equal(await a.evaluate(id => WaffleNavHost.doc().items.find(i => i.id === id).value, board.part.id), "Edited in Waffle",
          "the new comment survives the refusal");
        return now;
      }},
    ];
    if (listed instanceof Error) throw listed;
    const refusals = new RegExp(listed.source + "|" + UNLISTED_REFUSALS.map(quote).join("|"));
    let refused = null;
    for (const candidate of candidates) {
      await candidate.run();
      await settle(a, candidate.name);
      const count = await writes(a, altium.downloads);
      dialog = await exportDesign(a, "altium");
      const result = await reviewCopy(a, dialog);
      assert.doesNotMatch(result.status, RACED, "the review of '" + candidate.name + "' raced the live repour: " + result.status);
      if (result.enabled) {
        if (candidate.name === "unlock and move U2") assert.match(result.text, /true → false/, "boolean locked field renders clearly: " + result.text);
        console.log("NOTE the Altium source copy now accepts: " + candidate.name);
        await dialog.getByRole("button", {name: "Cancel", exact: true}).click();
        await dialog.waitFor({state: "hidden"});
        continue;
      }
      // A refusal is visible in the dialog, names a writer reason, and suggests KiCad/Waffle recovery (Gap 4).
      assert.equal(await dialog.getByRole("status").isVisible(), true, "the refusal is shown in the dialog");
      assert.match(result.status, refusals, "'" + candidate.name + "' is refused, but not with a writer refusal from " +
        "WRITER_REFUSALS: " + JSON.stringify(result.status));
      assert.match(result.status, /KiCad|Waffle/, "the refusal names KiCad/Waffle recovery: " + result.status);
      console.log("NOTE refused (" + candidate.name + ") in the Export Design dialog status line: " + result.status);
      await shot(a, "altium-refused");
      // Export stays disabled, and trying it anyway writes nothing.
      const write = dialog.getByRole("button", {name: "Export", exact: true});
      assert.equal(await write.isDisabled(), true, "Export is disabled after a refusal");
      await write.click({force: true});
      await settle(a, "the refused Export");
      assert.equal(await writes(a, altium.downloads), count, "a refused copy writes nothing");
      assert.equal(await dialog.isVisible(), true, "the dialog stays open on the refusal");
      // The edit is intact and its unsaved state is clear.
      const expected = await candidate.kept();
      assert.equal(await unsavedShown(a), true);
      assert.match(await a.title(), /^• /);
      // Gap 8: partial isolation writes accepted edits only while keeping Unsaved for the skipped edit.
      const isolateBtn = dialog.getByRole("button", {name: "Export accepted edits only", exact: true});
      if (await isolateBtn.isVisible()) {
        await isolateBtn.click();
        await a.waitForFunction(() => [...document.querySelectorAll("dialog[open] button")].some(b => b.textContent === "Export" && !b.disabled));
        const isoDownload = a.waitForEvent("download");
        await write.click();
        const isoCopy = await isoDownload;
        assert.match(isoCopy.suggestedFilename(), /\.PcbDoc$/);
        await dialog.waitFor({state: "hidden"});
        assert.equal(await unsavedShown(a), true, "an isolated export leaves Unsaved set for the skipped edit");
        dialog = await exportDesign(a, "altium");
      }
      await dialog.getByLabel("Format", {exact: true}).selectOption("board");
      await a.waitForFunction(() => [...document.querySelectorAll("dialog[open] button")].some(b => b.textContent === "Export" && !b.disabled));
      const kicadDownload = a.waitForEvent("download");
      await dialog.getByRole("button", {name: "Export", exact: true}).click();
      const fallback = kicadOracle.readBoard(await fs.readFile(await (await kicadDownload).path(), "utf8"));
      if (expected) {
        const u2 = fallback.footprints.find(f => f.ref === "U2");
        assert.ok(near(u2.x, expected.x, 1e-3) && near(u2.y, expected.y, 1e-3), "the KiCad board carries the refused edit: " + JSON.stringify([u2, expected]));
        if (expected.layer) assert.equal(u2.side, expected.layer === "Bottom" ? "bottom" : "top", "the KiCad board carries U2's flipped side: " + JSON.stringify([u2, expected]));
      }
      refused = candidate.name;
      break;
    }
    assert.ok(refused, "The Altium source copy accepted every candidate edit (" + candidates.map(c => c.name).join(", ") +
      "): the refusal step needs a new candidate edit the copy still refuses (see WRITER_REFUSALS in tests/e2e/edit-flow.py)");

    // Undo the blocked edit so remaining edits can save through File › Save via altium-source-copy (Gap 5 + Gap 9).
    await a.evaluate(() => WaffleNavHost.act("undo"));
    await settle(a, "undo blocked edit before binary Save");
    await a.getByRole("button", {name: "Save", exact: true}).click();
    const altiumFirst = a.locator("dialog.import-save-sheet").filter({has: a.locator("h2", {hasText: /as a Waffle project/})});
    await altiumFirst.waitFor();
    const toAltium = altiumFirst.getByRole("button", {name: "Export to Altium Designer…", exact: true});
    assert.equal(await toAltium.count(), 1);
    await toAltium.click();
    const binaryReview = a.locator("dialog.import-save-sheet").filter({has: a.locator("h2", {hasText: /^Export/})});
    await binaryReview.waitFor();
    const binaryTitle = await binaryReview.locator("h2").innerText();
    assert.match(binaryTitle, /Altium binary source copy/, "Save › Export to Altium Designer… routes through altium-source-copy: " + binaryTitle);
    await shot(a, "altium-save-binary");
    await binaryReview.locator("button.is-primary").click();
    await a.waitForFunction(() => WaffleNavHost.importSession()?.state === "exported" && !WaffleNavHost.isDirty());
    const [savedAltiumName] = await a.evaluate(() => saveback.saves.slice(-1));
    assert.match(savedAltiumName, /-edited\.PcbDoc$/i, "Save writes lossless -edited.PcbDoc directly: " + savedAltiumName);
    assert.equal(await unsavedShown(a), false, "binary Altium Save clears Unsaved");
    // Clean-history guard on Altium import as well:
    await a.getByRole("button", {name: "Save", exact: true}).click();
    assert.equal(await status(a), "No unsaved changes");

    // Durable WaffleHost write gating (Finding 1): multi-doc keeps Unsaved; single-doc clears Unsaved, updates state & hides hint.
    await a.evaluate(id => {
      const imp = WaffleNavHost.fileSession().imported;
      if (imp) { imp.state = "unsaved"; imp.exported = false; WaffleNavHost.importSessionChanged(); }
      WaffleNavHost.select([id]);
      WaffleNavHost.canvas().focus();
    }, board.part.id);
    await a.keyboard.press("Space");
    await a.waitForFunction(() => WaffleNavHost.isDirty());
    await settle(a, "rotate U2 before durable host copy checks");
    const extraSheetId = await a.evaluate(() => {
      const p = WaffleNavHost.project();
      const s = Waffle.sheet("schematic", "Companion Sheet");
      s.items.push({id: "extra-wire", kind: "wire", points: [[0, 0], [5, 0]]});
      p.documents.push(s);
      window.WaffleHost = {exportBinaryCopy: async () => true};
      return s.id;
    });
    let hostDlg = await exportDesign(a, "altium");
    await reviewCopy(a, hostDlg);
    await hostDlg.getByRole("button", {name: "Export", exact: true}).click();
    await hostDlg.waitFor({state: "hidden"});
    assert.equal(await unsavedShown(a), true, "multi-doc project keeps Unsaved when only one board was exported");
    assert.equal(await a.evaluate(() => WaffleNavHost.importSession()?.state), "unsaved");
    assert.equal(await a.locator(".import-save-hint").isVisible(), true, "multi-doc keeps import-save-hint visible");

    await a.evaluate(id => {
      const p = WaffleNavHost.project();
      p.documents = p.documents.filter(d => d.id !== id);
    }, extraSheetId);
    hostDlg = await exportDesign(a, "altium");
    await reviewCopy(a, hostDlg);
    await hostDlg.getByRole("button", {name: "Export", exact: true}).click();
    await hostDlg.waitFor({state: "hidden"});
    await a.waitForFunction(() => !WaffleNavHost.isDirty());
    await a.evaluate(() => { delete window.WaffleHost; });
    assert.equal(await unsavedShown(a), false, "single-doc durable binary copy clears Unsaved");
    assert.equal(await a.evaluate(() => WaffleNavHost.importSession()?.state), "exported");
    assert.equal(await a.locator(".import-save-hint").isVisible(), false, "single-doc durable copy hides import-save-hint");
    await a.getByRole("button", {name: "Save", exact: true}).click();
    assert.equal(await status(a), "No unsaved changes");

    assert.deepEqual(altium.errors, []);
    console.log("PASS Altium save-back: silent locked-object padlock cue, binary copy via Save & durable Export Design clears Unsaved, " +
      "browser download & multi-doc keep Unsaved, refusal (" + refused + ") isolates accepted edits, exports to KiCad, and Cmd+S clean guard passes");
  } finally {
    for (const context of contexts) await context.close().catch(() => {});
    await new Promise(resolve => app.close(resolve));
  }
};
