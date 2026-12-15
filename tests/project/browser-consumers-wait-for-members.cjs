"use strict";
// Every command that reads the whole project (prints, exports, reports, checks, releases) sees the
// project as a fully loaded window does, also when it runs first in a window that opened a folder
// and has not yet loaded every sheet and the library members only those sheets place.
// The commands come from the command registry (WaffleKeymap.commands()); each consumer-shaped one is
// either driven here or listed in UNDRIVABLE with the reason, so a new consumer fails until classified.
// A driven command passes when, by the time its dialog or result is up, every sheet it reads is
// loaded and every part on them has its definition: what it shows or writes is then the fully
// loaded result. Real app controls in Chromium, folder grants backed by a temporary directory, and
// the real MCP server to add the sheet the window has not loaded.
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

(async () => {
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
  const failures = [];
  try {
    const first = await open();
    const registry = await first.page.evaluate(() => WaffleKeymap.commands().map(c => c.id));
    const unloaded = await state(first.page, "schematic");
    await first.close();
    assert.ok(!unloaded.loaded.includes("Load"), "the window opens without the Load sheet: " + JSON.stringify(unloaded));
    const consumers = registry.filter(id => CONSUMER.test(id));
    const unclassified = consumers.filter(id => !ALL_DRIVEN[id] && !UNDRIVABLE[id]);
    assert.deepEqual(unclassified, [], "Classify each command that reads the whole project: add it to DRIVEN with the documents it reads, or to UNDRIVABLE with the reason");
    for (const id of Object.keys(DRIVEN)) {
      if (!registry.includes(id)) { failures.push(id + ": not in the command registry"); continue; }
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
            ". Require the project closure for this command (WaffleFolderProjectUI DONE, or session.requireClosure before it reads).");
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
})().catch(error => { console.error(error.message || error); process.exitCode = 1; });
