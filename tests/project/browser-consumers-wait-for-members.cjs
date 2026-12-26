"use strict";
// Every command that reads the whole project (prints, exports, reports, checks, releases) sees the
// project as a fully loaded window does, also when it runs first in a window that opened a folder
// and has not yet loaded every sheet and the library members only those sheets place.
// The commands come from the command registry (WaffleKeymap.commands()); each consumer-shaped one is
// either driven here or listed in UNDRIVABLE with the reason, so a new consumer fails until classified.
// A driven command passes when, by the time its dialog or result is up, every sheet it reads is
// loaded and every part on them has its definition: what it shows or writes is then the fully
// loaded result. Print and Export PDF work the other way (#465): the dialog opens at once, and the
// output reads every document it draws before it draws, and nothing else (OUTPUT_READS below).
// A command that opens the project's board or a sheet, and what places a part on one, reads it first too:
// the project has none only when the folder has none (reachesUnread).
// Real app controls in Chromium, folder grants backed by a temporary directory, and the real MCP
// server to add the sheet the window has not loaded.
// Run with installed Chrome and Playwright Core, Python 3, and on macOS the Swift toolchain.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {execFileSync} = require("node:child_process");
const {chromium} = require("../support/playwright.cjs");
const {createStaticServer} = require("../support/browser-app-server.cjs");
const {folderHost} = require("../support/browser-folder-host.cjs");

const root = path.resolve(__dirname, "../..");
// Commands that read the whole project, by registry id. Matching ids must be classified below.
const CONSUMER = /^(?:export|print|fab|output-jobs|compile|bom|drc|gerber-diff|revision-release|annotate)(?:-|$)/;
// Driven: the command, the documents its result reads ("schematic": every sheet; "pcb": the board;
// "active": the document in the editor, as Export Design's default format writes),
// and when it reads them: "dialog" (its dialog previews or lists the result) or "output" (on the
// dialog's primary button, when it writes the file).
const ALL_DRIVEN = {
  "print": ["schematic", "dialog"], "export-pdf": ["schematic", "dialog"], "bom": ["schematic", "dialog"],
  "compile": ["schematic", "dialog"], "annotate": ["schematic", "dialog"], "output-jobs": ["schematic", "dialog"],
  "fab": ["pcb", "dialog"], "drc": ["pcb", "dialog"],
  "export": ["active", "output"], "export-altium": ["schematic", "output"]
};
// The print dialog opens at once and lists every document; its output reads what it draws.
const OUTPUT_READS = new Set(["print", "export-pdf"]);
// ONLY=<id,…> drives just those commands.
const DRIVEN = process.env.ONLY ? Object.fromEntries(Object.entries(ALL_DRIVEN).filter(([id]) => process.env.ONLY.split(",").includes(id))) : ALL_DRIVEN;
const UNDRIVABLE = {
  "annotate-force": "edits every sheet's designators; its result is the edit, checked by tests/schematic annotate suites",
  "annotate-quiet": "as annotate-force, without a dialog",
  "annotate-reset": "as annotate-force: it clears designators",
  "drc-check-net": "needs a selected net on the board canvas",
  "drc-clear": "clears markers; reads nothing",
  "drc-next": "moves between existing markers; reads nothing",
  "drc-prev": "moves between existing markers; reads nothing",
  "drc-online": "a setting (live DRC on edit); the live checks follow loaded documents by design",
  "drc-waivers": "lists the board's waivers; reads the board document only",
  "export-kicad-mod": "exports the library panel's selection, not the project",
  "export-kicad-sym": "exports the library panel's selection, not the project",
  "export-pcblib": "exports the library panel's selection, not the project",
  "export-schlib": "exports the library panel's selection, not the project",
  "export-settings": "exports the app's preferences, not the project",
  "gerber-diff": "compares two Gerber sets the user picks from disk",
  "revision-release": "Start Rev only marks a draft; Release runs DRC, ERC and the output jobs (driven above) before it freezes"
};

require("../support/async-suite.cjs")(async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "waffle-consumers-")));
  const dir = path.join(tmp, "Sensor"), manifest = path.join(dir, "Sensor.waffle");
  fs.cpSync(path.join(root, "mcp/examples/sensor-interface"), dir, {recursive: true});
  fs.renameSync(path.join(dir, "Board.waffle"), manifest);
  // A sheet the window will not have loaded, placing a part whose definition only it uses.
  const setup = JSON.parse(execFileSync("python3", ["-B", path.join(root, "tests/support/mcp_calls.py"), manifest, JSON.stringify([
    {name: "run_command", arguments: {command: "add_document", args: {kind: "schematic", name: "Load"}, mode: "write"}},
    {name: "add_library_part", arguments: {def: "starter-led-0603", mode: "write"}},
    {name: "place_part", arguments: {sheet: "Load", def: "starter-led-0603", x: 50.8, y: 50.8, mode: "write"}}])], {encoding: "utf8", timeout: 180000}));
  assert.ok(setup.every(r => !r.error), "the MCP server sets up the Load sheet: " + JSON.stringify(setup));
  const server = createStaticServer({root: path.join(root, "app"), decode: true, requireFile: true});
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  const host = folderHost(browser, {url: "http://127.0.0.1:" + server.address().port + "/index.html"});
  host.pick(manifest);
  async function open() {
    const s = await host.session();
    await s.page.evaluate(() => { WafflePower.setMode("always"); WaffleNavHost.act("open"); });
    await s.page.waitForFunction(() => { const f = WaffleNavHost.folderProject?.(); return f && f.hasPresented(f.activeId); }, null, {timeout: 30000});
    return s;
  }
  // Which documents of a kind are loaded, and parts on loaded documents without their definition.
  const state = (page, kind) => page.evaluate(kind => {
    const h = WaffleNavHost, f = h.folderProject(), p = h.project(), lib = new Set(p.library.map(d => d.id));
    const docs = f.documents().filter(d => kind === "active" ? d.id === h.doc().id : d.kind === kind);
    const loaded = docs.filter(d => f.ownerReady(d.id)).map(d => d.name);
    const missing = p.documents.filter(d => docs.some(r => r.id === d.id) && Array.isArray(d.items))
      .flatMap(d => d.items.filter(i => i.def != null && !lib.has(i.def)).map(i => d.name + " " + (i.ref || i.id) + " -> " + i.def));
    return {documents: docs.map(d => d.name), loaded, missing};
  }, kind);
  // A member file loses its final byte (a truncated write); the returned function puts it back.
  const truncate = file => {
    const at = path.join(dir, file), was = fs.readFileSync(at);
    fs.writeFileSync(at, was.subarray(0, was.length - 1));
    return () => fs.writeFileSync(at, was);
  };
  // The PDF of every schematic sheet, as the print dialog's output makes it: its pages and the member files it read.
  const pdf = (page, documents) => page.evaluate(async documents => {
    const f = WaffleNavHost.folderProject(), P = await WaffleLazy.need("WafflePrint"), before = f.metrics().reads.length;
    const pages = await P.prepareDocument(WaffleNavHost.project(), {documents, attachments: false, date: new Date(0)}, {},
      r => r.pages.map(p => JSON.stringify(p.list)));
    return {pages, read: f.metrics().reads.slice(before).map(r => r.path)};
  }, documents);
  // Print and Export PDF: the dialog opens while the Load sheet's read is still held, so it waits for no
  // member. The output then reads every sheet it draws (Load among them), and not the board, which a
  // truncated write left unreadable; it equals the PDF made with the whole project loaded. With a sheet
  // it draws unreadable, it refuses and names the file.
  async function outputReads(id, files) {
    const problems = [], s = await open();
    try {
      const gate = host.hold(files.load);
      await s.page.evaluate(id => WaffleNavHost.act(id), id);
      const up = await s.page.waitForFunction(() => document.querySelector("dialog[open]"), null, {timeout: 15000}).then(() => true, () => false);
      const loadRead = await s.page.evaluate(id => WaffleNavHost.folderProject().ownerReady(id), files.loadId);
      gate.release();
      if (!up) problems.push("its dialog did not open while the Load sheet's read was held: the dialog waits for members it need not read");
      else if (loadRead) problems.push("the Load sheet was read before the dialog opened");
      if (up) await s.page.keyboard.press("Escape");
      const restore = truncate(files.board);
      let one;
      try { one = await pdf(s.page, files.sheets); }
      catch (error) { problems.push("the PDF of every sheet failed on the board it does not draw: " + error.message.split("\n")[0]); }
      finally { restore(); }
      if (one) {
        if (!one.read.includes(files.load)) problems.push("the PDF did not read " + files.load + " before drawing it; it read " + JSON.stringify(one.read));
        if (one.read.includes(files.board)) problems.push("the PDF of the sheets read the board " + files.board);
        if (await s.page.evaluate(id => WaffleNavHost.folderProject().ownerReady(id), files.boardId)) problems.push("the board was loaded for a PDF of the sheets");
        await s.page.evaluate(() => WaffleNavHost.folderProject().requireClosure({purpose: "print"}));
        const full = await pdf(s.page, files.sheets);
        if (full.read.length) problems.push("with the whole project loaded the PDF still read " + JSON.stringify(full.read));
        if (JSON.stringify(full.pages) !== JSON.stringify(one.pages)) problems.push("the PDF made on demand differs from the one made with the whole project loaded");
      }
      for (const e of s.errors) problems.push("page error: " + e.split("\n")[0]);
    } finally { await s.close(); }
    const t = await open(), restore = truncate(files.load);
    try {
      const refused = await pdf(t.page, files.sheets).then(() => null, error => error.message);
      if (!refused) problems.push("the PDF of every sheet was made with " + files.load + " unreadable");
      else if (!refused.includes(files.load)) problems.push("the PDF refused without naming " + files.load + ": " + refused.split("\n")[0]);
    } finally { restore(); await t.close(); }
    return problems;
  }
  // From a window that has read only the sheet in front, then only the board: each command of keymap.js PROJECT_COMMANDS
  // that needs the other, as Quick Search starts it, and a part placed there.
  async function reachesUnread() {
    const dir = path.join(tmp, "Two"), manifest = path.join(dir, "Board.waffle"), problems = [];
    let count = 0;
    fs.cpSync(path.join(root, "mcp/examples/sensor-interface"), dir, {recursive: true});
    host.pick(manifest);
    for (const [front, other] of [["schematic", "pcb"], ["pcb", "schematic"]]) {
      // (The project opens on its first document.)
      if (front === "pcb") fs.writeFileSync(manifest, fs.readFileSync(manifest, "utf8").replace('"order":"e","path":"Sensor', '"order":"A","path":"Sensor'));
      let ids = null;
      for (let n = 0; !ids || n < ids.length; n++) {
        const s = await open(), read = kind => WaffleNavHost.project().documents.some(d => d.kind === kind);
        try {
          assert.deepEqual(await s.page.evaluate(() => WaffleNavHost.project().documents.map(d => d.kind)), [front], "the window has read one document");
          ids ||= ["place a part", ...await s.page.evaluate(need => [...new Set([...[...document.querySelectorAll(".menu-items [data-action]")].map(b => b.dataset.action), ...WaffleKeymap.commands().map(c => c.action || c.id)])]
            .filter(a => WaffleKeymap.wholeProject(a, need)), other === "pcb" ? "board" : "sheet")];
          await s.page.evaluate(([id, other]) => {
            const h = WaffleNavHost, own = WaffleKeymap.command(id);
            if (id === "place a part") h.placeDef(h.project().library[0], other); else if (own?.run) h.executeKey(own); else h.act(id);
          }, [ids[n], other]);
          const reached = test => s.page.waitForFunction(test, other, {timeout: 10000}).then(() => true, () => false);
          if (!await reached(read) || n === 0 && !await reached(kind => WaffleNavHost.doc().kind === kind && WaffleNavHost.tool() === "place"))
            problems.push(ids[n] + " with the " + front + " in front: " + await s.page.evaluate(() => WaffleNavHost.lastInfo()));
          for (const e of s.errors) problems.push(ids[n] + ": page error: " + e.split("\n")[0]);
          count++;
        } finally { await s.close(); }
      }
      assert.ok(ids.length > 10, "the commands that need the " + other + ": " + ids);
    }
    host.pick(path.join(tmp, "Sensor", "Sensor.waffle"));
    if (!problems.length) console.log("PASS " + count + " starts read the board or the sheet they need");
    else for (const p of problems) console.error("FAIL " + p);
    return problems;
  }
  const failures = [];
  try {
    failures.push(...await reachesUnread());
    const first = await open();
    const registry = await first.page.evaluate(() => WaffleKeymap.commands().map(c => c.id));
    const unloaded = await state(first.page, "schematic");
    const files = await first.page.evaluate(() => {
      const f = WaffleNavHost.folderProject(), rows = f.documents(), load = rows.find(d => d.name === "Load"), board = rows.find(d => d.kind === "pcb");
      return {load: f.getDocumentRef(load.id).path, loadId: load.id, board: f.getDocumentRef(board.id).path, boardId: board.id,
        sheets: rows.filter(d => d.kind === "schematic").map(d => d.id)};
    });
    await first.close();
    assert.ok(!unloaded.loaded.includes("Load"), "the window opens without the Load sheet: " + JSON.stringify(unloaded));
    const consumers = registry.filter(id => CONSUMER.test(id));
    const unclassified = consumers.filter(id => !ALL_DRIVEN[id] && !UNDRIVABLE[id]);
    assert.deepEqual(unclassified, [], "Classify each command that reads the whole project: add it to DRIVEN with the documents it reads, or to UNDRIVABLE with the reason");
    for (const id of Object.keys(DRIVEN)) {
      if (!registry.includes(id)) { failures.push(id + ": not in the command registry"); continue; }
      if (OUTPUT_READS.has(id)) {
        const problems = await outputReads(id, files);
        if (!problems.length) console.log("PASS " + id + " opens its dialog at once; its output reads every sheet it draws, not the board, and refuses naming an unreadable sheet");
        else { failures.push(id); for (const p of problems) console.error("FAIL " + id + ": " + p); }
        continue;
      }
      const s = await open();
      try {
        const [kind, at] = DRIVEN[id];
        if (kind === "pcb") {
          await s.page.locator("#documents [role=treeitem]").filter({hasText: "Sensor board"}).first().click();
          await s.page.waitForFunction(() => WaffleNavHost.doc().kind === "pcb" && WaffleNavHost.folderProject().hasPresented(WaffleNavHost.doc().id));
        }
        await s.page.evaluate(id => WaffleNavHost.act(id), id);
        // Its dialog or result, or a quiet second for commands that work in place.
        const dialog = await s.page.waitForFunction(() => document.querySelector("dialog[open]"), null, {timeout: 15000}).then(() => true, () => false);
        if (process.env.CONSUMER_SHOTS) await s.page.screenshot({path: path.join(process.env.CONSUMER_SHOTS, id + ".png")});
        if (!dialog) await s.page.waitForTimeout(1000);
        let output = "";
        if (at === "output") {
          assert.ok(dialog, id + " opens a dialog");
          const download = s.page.waitForEvent("download", {timeout: 30000}).catch(() => null);
          const title = await s.page.locator("dialog[open]").last().locator("h2").first().textContent().catch(() => "");
          const primary = s.page.locator("dialog[open]").last().locator("[data-variant=primary], button[type=submit]").first();
          output = " (dialog " + JSON.stringify(title) + ", button " + JSON.stringify(await primary.textContent()) + ")";
          await primary.click();
          const file = await download;
          assert.ok(file, id + " writes its output" + output);
          output += " writing " + file.suggestedFilename();
        }
        const got = await state(s.page, kind);
        const ok = got.loaded.length === got.documents.length && !got.missing.length;
        if (ok) console.log("PASS " + id + " reads " + {pcb: "the board", schematic: "every sheet", active: "the active document"}[kind] + " with every definition");
        else {
          failures.push(id);
          console.error("FAIL " + id + output + ": its dialog or result is up with sheets " + JSON.stringify(got.documents.filter(n => !got.loaded.includes(n))) +
            " not loaded" + (got.missing.length ? " and parts without definitions " + JSON.stringify(got.missing) : "") +
            ". Require the project closure for this command (keymap.js PROJECT_COMMANDS, 'all', or session.requireClosure before it reads).");
        }
        for (const e of s.errors) console.error("  page error: " + e.split("\n")[0]);
      } finally { await s.close(); }
    }
    console.log("Not driven (" + Object.keys(UNDRIVABLE).length + "): " + Object.entries(UNDRIVABLE).map(([id, why]) => id + " (" + why + ")").join("; "));
    assert.deepEqual(failures, [], failures.length + " command(s) read a project with sheets or definitions not loaded (above)");
  } finally {
    await browser.close(); server.close();
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});
