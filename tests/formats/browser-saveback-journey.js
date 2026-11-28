"use strict";

// What a person sees when they edit an imported board in place and save it back.
// Drives the real app in Chromium: Open from Welcome, pointer drags on the canvas, the first
// Save sheet, File › Export › Export Design and the browser's own download. The harness supplies
// only the user's picker selections (Chromium's real file handles, in OPFS) and frames the view.
//   KiCad:  open demo.kicad_pcb, drag a footprint and a via, Save › Export to KiCad, reopen the file.
//   Altium: open the edit flow's PcbDoc, a locked footprint refuses to move, slide a via and write
//           the Altium source copy, then an edit the copy refuses (WRITER_REFUSALS in
//           tests/e2e/edit-flow.py, read at run time): it must be shown, name its reason, keep the
//           edit and write nothing. When the copy accepts every candidate the step is skipped.
const assert = require("node:assert/strict"), fs = require("node:fs/promises"), path = require("node:path");
const {createStaticServer} = require("../support/browser-app-server.cjs");
const kicadOracle = require("../e2e/kicad-oracle.cjs"), altiumOracle = require("../e2e/altium-oracle.cjs");
require("../../app/formats/sexpr.js");

const ROOT = path.resolve(__dirname, "../..");
const KICAD = path.join(ROOT, "tests/fixtures/import/demo.kicad_pcb");
const ALTIUM = path.join(ROOT, "tests/fixtures/altium/pidp11-io-expander/PiDP11IOExpander.PcbDoc");

// The binary Altium writer's refusals, as the edit flow lists them.
async function writerRefusals() {
  const py = await fs.readFile(path.join(ROOT, "tests/e2e/edit-flow.py"), "utf8"), named = {};
  for (const [, name, text] of py.matchAll(/^(\w+) = "([^"]+)"/gm)) named[name] = text;
  const list = /^WRITER_REFUSALS = "\|"\.join\(\(([\s\S]*?)\)\)/m.exec(py);
  assert.ok(list, "tests/e2e/edit-flow.py still lists WRITER_REFUSALS");
  const parts = [...list[1].matchAll(/"([^"]+)"|\b([A-Z_]+)\b/g)].map(([, text, name]) => text ?? named[name]);
  assert.ok(parts.length >= 5 && parts.every(Boolean), "every WRITER_REFUSALS entry resolves to text");
  return new RegExp(parts.map(s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"));
}

module.exports = async function saveBackJourney(browser, {screenshotDir} = {}) {
  const refusals = await writerRefusals();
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
    await page.waitForFunction(() => globalThis.AtriumNavHost?.importSession()?.state === "unsaved", null, {timeout: 60000});
    // Import opens on its Import Report; the person switches to the board tab.
    await page.locator('#document-tabs [data-kind="pcb"]').first().click();
    await page.waitForFunction(() => AtriumNavHost.doc()?.kind === "pcb");
    return {page, errors, downloads};
  }
  const screen = (page, at) => page.evaluate(at => {
    const h = AtriumNavHost, box = h.canvas().getBoundingClientRect(), [x, y] = h.view().worldToScreen(at);
    return [box.left + x, box.top + y];
  }, at);
  async function drag(page, from, to) {
    await page.mouse.move(...await screen(page, from));
    await page.mouse.down();
    const end = await screen(page, to);
    await page.mouse.move(end[0], end[1], {steps: 8});
    await page.mouse.up();
  }
  // The harness frames the view on the object the person is about to drag.
  const frame = (page, at, scale) => page.evaluate(({at, scale}) => {
    const h = AtriumNavHost;
    h.view().restoreCamera({...h.view().camera(), cx: at[0], cy: at[1], scale});
    h.redraw();
  }, {at, scale});
  const item = (page, id) => page.evaluate(id => {
    const i = AtriumNavHost.doc().items.find(i => i.id === id);
    return i && {x: i.x, y: i.y, angle: i.angle || 0, locked: i.locked === true};
  }, id);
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
    return {status: await dialog.getByRole("status").innerText(), text: await dialog.innerText(),
      enabled: await dialog.getByRole("button", {name: "Export", exact: true}).isEnabled()};
  }

  try {
    // ---------------- KiCad: edit in place and save back as KiCad ----------------
    const original = await fs.readFile(KICAD);
    const kicad = await open({name: "demo.kicad_pcb", bytes: original});
    const k = kicad.page;
    assert.match(await k.locator(".import-save-hint").innerText(), /Imported from KiCad/);
    const placed = await k.evaluate(() => {
      const d = AtriumNavHost.doc(), part = d.items.find(i => i.kind === "part" && i.ref === "R1");
      const via = d.items.filter(i => i.kind === "via" && i.net).sort((a, b) => a.x - b.x || a.y - b.y)[0];
      return {part: {id: part.id, x: part.x, y: part.y}, via: {id: via.id, x: via.x, y: via.y}};
    });
    await frame(k, [25, 20], 24);
    const copper = () => k.evaluate(() => AtriumNavHost.doc().items.filter(i => i.kind === "track").map(t => JSON.stringify(t.points)));
    const tracksBefore = await copper();
    await drag(k, [placed.part.x, placed.part.y], [placed.part.x + 2.5, placed.part.y]);
    const r1 = await item(k, placed.part.id);
    assert.deepEqual(await k.evaluate(() => AtriumNavHost.selection()), [placed.part.id], "the drag selects R1");
    assert.ok(near(r1.x, placed.part.x + 2.5, .3) && near(r1.y, placed.part.y, .3), "R1 follows the pointer: " + JSON.stringify(r1));
    await drag(k, [placed.via.x, placed.via.y], [placed.via.x + 1, placed.via.y]);
    const via = await item(k, placed.via.id);
    assert.ok(near(via.x, placed.via.x + 1, .3) && near(via.y, placed.via.y, .3), "the via follows the pointer: " + JSON.stringify(via));
    // Gap: parts and vias keep their tracks only once the lazy router has loaded. On a freshly
    // imported board it has not, so both drags leave every track where it was, without a word.
    assert.equal(await k.evaluate(() => !!globalThis.AtriumRouter), false, "the router is now loaded before the first drag: assert the tracks follow");
    assert.deepEqual(await copper(), tracksBefore, "the tracks now follow a cold drag: update this test and the report");
    assert.equal(await unsavedShown(k), true, "the status bar shows Unsaved");
    assert.match(await k.title(), /^• /);
    await shot(k, "kicad-edited");
    const edited = await k.evaluate(() => AtriumNavHost.doc().items.filter(i => i.kind === "part" || i.kind === "via")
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
    await k.waitForFunction(() => AtriumNavHost.importSession()?.state === "exported" && !AtriumNavHost.isDirty());
    const [savedName] = await k.evaluate(() => saveback.saves);
    assert.match(await status(k), new RegExp("Exported " + savedName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(await unsavedShown(k), false, "the saved design no longer shows Unsaved");
    assert.doesNotMatch(await k.title(), /^• /);
    await shot(k, "kicad-saved");
    let written = Buffer.from(await k.evaluate(name => saveback.read("saved/" + name), savedName));
    // Gap: Save › Export to KiCad writes a project ZIP ("demo export.zip"), not demo.kicad_pcb,
    // so the person cannot save over or beside the board they opened. Take the board out of it.
    if (/\.zip$/i.test(savedName)) {
      const members = AtriumImportFormats.unzip(new Uint8Array(written));
      const board = [...members.keys()].filter(name => /\.kicad_pcb$/i.test(name));
      assert.equal(board.length, 1, "the saved ZIP holds one board: " + [...members.keys()]);
      console.log("NOTE KiCad save-back wrote " + savedName + " holding " + [...members.keys()].join(", "));
      written = Buffer.from(members.get(board[0]));
    }
    assert.deepEqual(await fs.readFile(KICAD), original, "the vendored source is untouched");
    // Independent reader: the file carries both edits.
    const oracle = kicadOracle.readBoard(written.toString("utf8"));
    const r1Out = oracle.footprints.find(f => f.ref === "R1");
    assert.ok(near(r1Out.x, r1.x) && near(r1Out.y, r1.y), "the KiCad file places R1 where it was dropped");
    assert.ok(oracle.vias.some(v => near(v.at[0], via.x) && near(v.at[1], via.y)), "the KiCad file holds the slid via");
    // The person opens the saved board again: it reads as the edited model.
    const again = await open({name: "demo.kicad_pcb", bytes: written});
    const reread = await again.page.evaluate(() => AtriumNavHost.doc().items.filter(i => i.kind === "part" || i.kind === "via")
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
      const d = AtriumNavHost.doc(), part = d.items.find(i => i.kind === "part" && i.ref === "U2");
      const [via, spare] = d.items.filter(i => i.kind === "via" && i.net && i.locked !== true).sort((a, b) => a.x - b.x || a.y - b.y);
      return {part: {id: part.id, x: part.x, y: part.y, locked: part.locked === true}, via: {id: via.id, x: via.x, y: via.y},
        spare: {id: spare.id, x: spare.x, y: spare.y}};
    });
    assert.equal(board.part.locked, true, "U2 keeps its Altium lock");

    // A locked footprint refuses the drag and says why.
    await frame(a, [board.part.x, board.part.y], 40);
    const revision = await a.evaluate(() => AtriumNavHost.revision());
    await drag(a, [board.part.x, board.part.y], [board.part.x + 1, board.part.y]);
    const lock = a.getByRole("dialog", {name: "Locked objects"});
    await lock.waitFor();
    assert.match(await lock.innerText(), /1 selected object is locked\. Move anyway\?/);
    for (const name of ["Cancel", "Move anyway", "Unlock all in selection"]) await lock.getByRole("button", {name, exact: true}).waitFor();
    await shot(a, "altium-locked");
    await lock.getByRole("button", {name: "Cancel", exact: true}).click();
    await lock.waitFor({state: "hidden"});
    assert.deepEqual(await item(a, board.part.id), {x: board.part.x, y: board.part.y, angle: (await item(a, board.part.id)).angle, locked: true});
    assert.equal(await a.evaluate(() => AtriumNavHost.revision()), revision, "the refused drag changes nothing");

    // Slide an unlocked via; the Altium source copy holds it.
    await frame(a, [board.via.x, board.via.y], 40);
    await drag(a, [board.via.x, board.via.y], [board.via.x + .5, board.via.y]);
    const slid = await item(a, board.via.id);
    assert.ok(near(slid.x, board.via.x + .5, .3) && near(slid.y, board.via.y, .3), "the via follows the pointer: " + JSON.stringify(slid));
    let dialog = await exportDesign(a, "altium");
    const accepted = await reviewCopy(a, dialog);
    assert.equal(accepted.enabled, true, "the copy accepts a slid via: " + accepted.text);
    assert.match(accepted.text, /edited fields? · /);
    assert.match(accepted.text, /vias6\/data#\d+/);
    await shot(a, "altium-copy-review");
    const before = altium.downloads.length, downloading = a.waitForEvent("download");
    await dialog.getByRole("button", {name: "Export", exact: true}).click();
    const copy = await downloading;
    assert.equal(await copy.failure(), null);
    assert.notEqual(copy.suggestedFilename().toLowerCase(), path.basename(ALTIUM).toLowerCase(), "the copy never takes the original's name");
    assert.match(copy.suggestedFilename(), /\.PcbDoc$/);
    await dialog.waitFor({state: "hidden"});
    assert.match(await status(a), new RegExp("Exported " + copy.suggestedFilename().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    // An exported copy is not a project save: the design still shows Unsaved.
    assert.equal(await unsavedShown(a), true);
    await shot(a, "altium-copied");
    const copied = altiumOracle.readBoard(new Uint8Array(await fs.readFile(await copy.path())));
    const source = altiumOracle.readBoard(new Uint8Array(altiumBytes));
    assert.ok(copied.vias.some(v => near(v.x, slid.x, 1e-3) && near(-v.y, slid.y, 1e-3)), "the copy holds the slid via");
    assert.ok(!copied.vias.some(v => near(v.x, board.via.x, 1e-3) && near(-v.y, board.via.y, 1e-3)), "the via left its old place");
    assert.deepEqual(copied.components, source.components, "the copy keeps every component as it was");
    assert.equal(altium.downloads.length, before + 1);

    // Edits the copy may refuse, tried in order until one is. The first unlocks U2 through the
    // lock prompt and moves it, the way a person would to move a part Altium locked.
    const candidates = [
      {name: "unlock and move U2", async run() {
        await frame(a, [board.part.x, board.part.y], 40);
        await drag(a, [board.part.x, board.part.y], [board.part.x + 1, board.part.y]);
        await lock.getByRole("button", {name: "Unlock all in selection", exact: true}).click();
        await lock.waitFor({state: "hidden"});
        assert.equal((await item(a, board.part.id)).locked, false, "U2 is unlocked");
        console.log("NOTE after Unlock all in selection the status reads: " + await status(a));
        await shot(a, "altium-unlocked");
        // The prompt unlocks but does not continue the drag: the person drags again.
        await drag(a, [board.part.x, board.part.y], [board.part.x + 1, board.part.y]);
        const moved = await item(a, board.part.id);
        assert.ok(near(moved.x, board.part.x + 1, .3), "U2 follows the pointer once unlocked: " + JSON.stringify(moved));
        return moved;
      }},
      {name: "rotate U2", async run() {
        const turned = await item(a, board.part.id);
        await frame(a, [turned.x, turned.y], 40);
        await a.mouse.click(...await screen(a, [turned.x, turned.y]));
        await a.waitForFunction(id => AtriumNavHost.selection().includes(id), board.part.id);
        await a.keyboard.press("Space");
        await a.waitForFunction(({id, angle}) => (AtriumNavHost.doc().items.find(i => i.id === id).angle || 0) !== angle,
          {id: board.part.id, angle: turned.angle});
        return item(a, board.part.id);
      }},
      // (Not the slid via: its new clearance problem marker takes the click.)
      {name: "delete a via", async run() {
        await frame(a, [board.spare.x, board.spare.y], 40);
        await a.mouse.click(...await screen(a, [board.spare.x, board.spare.y]));
        await a.waitForFunction(id => AtriumNavHost.selection().includes(id), board.spare.id);
        await a.keyboard.press("Delete");
        await a.waitForFunction(id => !AtriumNavHost.doc().items.some(i => i.id === id), board.spare.id);
        return null;
      }},
    ];
    let refused = null;
    for (const candidate of candidates) {
      const expected = await candidate.run();
      dialog = await exportDesign(a, "altium");
      const result = await reviewCopy(a, dialog), count = altium.downloads.length;
      if (result.enabled) {
        console.log("NOTE the Altium source copy now accepts: " + candidate.name);
        await dialog.getByRole("button", {name: "Cancel", exact: true}).click();
        await dialog.waitFor({state: "hidden"});
        continue;
      }
      // A refusal is visible in the dialog, names its reason in a sentence (not raw exception
      // text) and leaves Export disabled.
      assert.equal(await dialog.getByRole("status").isVisible(), true);
      assert.match(result.status, /\w.*\.$/, "the refusal is a sentence: " + result.status);
      assert.doesNotMatch(result.status, /\b(TypeError|ReferenceError|RangeError|undefined|null|NaN)\b|Cannot read|at \w+ \(/);
      // Deleting a via says "added, removed, or has no unique retained record" (source-copy.js),
      // which the edit flow's list does not name: the edit flow never deletes.
      if (!refusals.test(result.status)) console.log("NOTE refusal outside WRITER_REFUSALS: " + result.status);
      console.log("NOTE refused (" + candidate.name + ") in the Export Design dialog status line: " + result.status);
      await shot(a, "altium-refused");
      // The edit is intact, its unsaved state is clear and nothing was written.
      // (The revision may advance meanwhile: the live repour after a move is its own edit.)
      if (expected) assert.deepEqual(await item(a, board.part.id), expected);
      else assert.equal(await a.evaluate(id => AtriumNavHost.doc().items.some(i => i.id === id), board.spare.id), false);
      assert.equal(await unsavedShown(a), true);
      assert.match(await a.title(), /^• /);
      assert.equal(altium.downloads.length, count, "a refused copy writes nothing");
      // Gap: the refusal names no way forward. The Format list does offer KiCad, and the edited
      // board writes there; Save as Waffle Project is the other route.
      assert.doesNotMatch(result.status, /KiCad|Waffle/, "the refusal now names a way forward; update this test and the report");
      await dialog.getByLabel("Format", {exact: true}).selectOption("board");
      await dialog.getByRole("button", {name: "Export", exact: true}).waitFor();
      await a.waitForFunction(() => [...document.querySelectorAll("dialog[open] button")].some(b => b.textContent === "Export" && !b.disabled));
      const kicadDownload = a.waitForEvent("download");
      await dialog.getByRole("button", {name: "Export", exact: true}).click();
      const fallback = kicadOracle.readBoard(await fs.readFile(await (await kicadDownload).path(), "utf8"));
      if (expected) {
        const u2 = fallback.footprints.find(f => f.ref === "U2");
        assert.ok(near(u2.x, expected.x, 1e-3) && near(u2.y, expected.y, 1e-3), "the KiCad board carries the refused edit: " + JSON.stringify([u2, expected]));
      }
      refused = candidate.name;
      break;
    }
    if (!refused) console.log("SKIP Altium refusal: the source copy accepted every candidate edit (" + candidates.map(c => c.name).join(", ") + ")");

    // File › Save on the same import: the first Save sheet offers Altium, which is the ASCII
    // project writer. Gap: the binary source copy is reachable only from Export Design.
    await a.getByRole("button", {name: "Save", exact: true}).click();
    const altiumFirst = a.locator("dialog.import-save-sheet").filter({has: a.locator("h2", {hasText: /as a Waffle project/})});
    await altiumFirst.getByRole("button", {name: "Export to Altium Designer…", exact: true}).click();
    const ascii = a.locator("dialog.import-save-sheet").filter({has: a.locator("h2", {hasText: /^Export/})});
    assert.match(await ascii.locator("h2").innerText(), /\(ASCII\)/);
    await shot(a, "altium-save-ascii");
    await ascii.getByRole("button", {name: "Cancel", exact: true}).click();
    await ascii.waitFor({state: "hidden"});
    assert.equal(await unsavedShown(a), true);
    assert.deepEqual(altium.errors, []);
    console.log("PASS Altium save-back: a locked footprint refuses the drag and says why, a slid via writes the source copy" +
      (refused ? ", and a refused edit (" + refused + ") is shown, kept, unwritten and still exports to KiCad" : "") +
      "; File › Save offers the ASCII project");
  } finally {
    for (const context of contexts) await context.close().catch(() => {});
    await new Promise(resolve => app.close(resolve));
  }
};
