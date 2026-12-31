"use strict";
// The name a user chooses for a project or document is the name stored on disk and the name every
// part of the window shows, now and in a fresh window opening the folder: chosen = stored = shown.
// Covers New project, the first Save of an untitled project, Save As, and Rename Document followed
// by Save. The host's chooser creates the folder the user names, with the project file named after
// it (<typed>/<typed>.waffle), as the hosts do; native/*/tests check each host's own naming.
// Real app controls and workers in Chromium, with native folder grants backed by a temporary directory.
// Run with installed Chrome and Playwright Core.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {chromium} = require("../support/playwright.cjs");
const {createStaticServer} = require("../support/browser-app-server.cjs");
const {folderHost} = require("../support/browser-folder-host.cjs");
const {digest} = require("../support/browser-project-digest.cjs");

const app = path.resolve(__dirname, "../../app");
// The project name stored in a manifest, and each document's name.
function stored(manifest) {
  const rows = fs.readFileSync(manifest, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line));
  return {project: rows[0].name, documents: rows.filter(r => r.kind === "document").map(r => r.name).sort()};
}
// What the window shows of the project's name and its documents' names.
async function shown(page) {
  const {chrome, model} = await digest(page);
  return {project: model.project.name, header: chrome.header, title: chrome.title.replace(/^• /, "").replace(/ — Waffle$/, ""),
    addLabel: chrome.addLabel?.replace(/^Add to /, ""), documents: model.project.documents.map(d => d.split(" ").slice(2).join(" ")).sort(),
    tree: chrome.tree.map(r => r.replace(/ \(dirty\)$/, "")).sort()};
}
function agree(label, chosen, store, show) {
  const want = {project: chosen, header: chosen, title: chosen, addLabel: chosen};
  const got = {project: show.project, header: show.header, title: show.title, addLabel: show.addLabel};
  assert.deepEqual({stored: store.project, ...got}, {stored: chosen, ...want}, label + ": the chosen name \"" + chosen + "\" is stored and shown");
  assert.deepEqual(show.documents, store.documents, label + ": the stored document names are the window's");
}

require("../support/async-suite.cjs")(async () => {
  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "waffle-name-agrees-")));
  const server = createStaticServer({root: app, decode: true, requireFile: true});
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const browser = await chromium.launch({headless: true, ...(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"})});
  const host = folderHost(browser, {url: "http://127.0.0.1:" + server.address().port + "/index.html"});
  const failures = [];
  const check = async (label, fn) => {
    try { await fn(); console.log("PASS " + label); }
    catch (error) { failures.push(label); console.error("FAIL " + label + "\n  " + String(error.message).split("\n").join("\n  ")); }
  };
  // The host's chooser: the user names a new folder, and the project file is named after it.
  let chosen = 0;
  const chooser = typed => () => path.join(tmp, String(++chosen), typed, typed + ".waffle");
  const prompt = async (page, title, value, confirm) => {
    const dialog = page.getByRole("dialog", {name: title, exact: true});
    await dialog.getByRole("textbox").fill(value);
    await dialog.getByRole("button", {name: confirm, exact: true}).click();
  };
  // Saves (or Saves As) through the editor; resolves to the manifest the host's chooser created, or the current one.
  let made = null;
  const save = async (page, action = "save") => {
    made = null;
    const before = await page.evaluate(() => WaffleNavHost.folderProject?.()?.grant ?? null);
    await page.evaluate(action => action === "save-as" ? WaffleNavHost.act("save-as") : WaffleNavHost.saveAll({download: false}), action);
    await page.waitForFunction(([before, created]) => { const f = WaffleNavHost.folderProject?.();
      return f && !f.pendingSave && !f.dirty && (!created || f.grant !== before); }, [before, action === "save-as" || !before]);
    return made;
  };
  const cold = async manifest => {
    host.pick(manifest);
    const s = await host.session();
    try {
      await s.page.evaluate(() => WaffleNavHost.act("open"));
      await s.page.waitForFunction(() => { const f = WaffleNavHost.folderProject?.(); return f && f.hasPresented(f.activeId); });
      return await shown(s.page);
    } finally { await s.close(); }
  };
  try {
    await check("first Save of an untitled project", async () => {
      const s = await host.session();
      try {
        host.create(q => made = chooser("USB Bridge")(q));
        const manifest = await save(s.page), disk = stored(manifest);
        agree("after the first Save", "USB Bridge", disk, await shown(s.page));
        agree("in a fresh window", "USB Bridge", disk, await cold(manifest));
      } finally { await s.close(); }
    });
    await check("File Open protects edits and Undo across the native folder handoff", async () => {
      const s = await host.session(), {page} = s;
      try {
        host.create(q => made = chooser("Source")(q));
        const source = await save(page);
        host.create(q => made = chooser("Working")(q));
        const working = await save(page, "save-as");
        host.pick(source);
        // A late edit during reading still belongs to Working and needs another prompt.
        await page.evaluate(() => {
          const h = WaffleNavHost, read = WaffleHost.folderRead;
          WaffleHost.folderRead = async request => {
            WaffleHost.folderRead = read;
            const doc = h.doc();
            h.edit(() => { doc.name = "Late edit"; }, undefined, [{doc, items: [], fields: ["name"]}]);
            return read(request);
          };
          globalThis.opening = WaffleHost.open().then(files => h.openFiles(files));
        });
        await page.getByRole("dialog", {name:/Save changes/}).getByRole("button", {name:"Cancel"}).click();
        assert.equal(await page.evaluate(() => opening), false);
        await save(page);
        assert.ok(stored(working).documents.includes("Late edit"));
        // Neither a failed nor a successful native handoff can silently discard an accepted edit.
        for (const success of [false, true]) {
          const result = await page.evaluate(async success => {
            const h = WaffleNavHost, old = h.folderProject(), doc = h.doc(), adopt = WaffleHost.folderAdopt;
            const before = h.undoSteps().history.length;
            let refused, preserved;
            WaffleHost.folderAdopt = async request => {
              await Promise.resolve();
              refused = h.edit(() => { doc.name = "Lost"; }, undefined, [{doc, items: [], fields: ["name"]}]) === false;
              h.act("undo");
              preserved = before > 0 && h.undoSteps().history.length === before && !h.isDirty() && h.doc().name === "Late edit";
              if (!success) throw Error("Native refusal");
              return adopt(request);
            };
            const opened = await h.openFiles(await WaffleHost.open());
            WaffleHost.folderAdopt = adopt;
            const changed = h.folderProject() !== old, target = h.doc();
            const editable = h.edit(() => { target.name = "After open"; }, undefined, [{doc:target, items:[], fields:["name"]}]);
            return {opened, changed, refused, preserved, editable};
          }, success);
          assert.deepEqual(result, {opened:success, changed:success, refused:true, preserved:true, editable:true});
          if (!success) {
            await page.getByRole("button", {name:"Close", exact:true}).click();
            await page.evaluate(() => WaffleNavHost.act("undo"));
            await save(page);
          }
        }
        assert.ok(!stored(source).documents.includes("Late edit"));
      } finally { await s.close(); }
    });
    await check("New project, first Save, Save As, Rename Document", async () => {
      const s = await host.session();
      try {
        await s.page.evaluate(() => WaffleNavHost.act("new"));
        await prompt(s.page, "New project", "Motor driver", "Create");
        await s.page.waitForFunction(() => WaffleNavHost.project().name === "Motor driver");
        host.create(q => made = chooser("Motor driver")(q));
        const named = await save(s.page);
        agree("a new project after its first Save", "Motor driver", stored(named), await shown(s.page));
        agree("a new project in a fresh window", "Motor driver", stored(named), await cold(named));
        // Save As writes a copy to a new folder; the window now edits the copy.
        host.create(q => made = chooser("Bench copy")(q));
        const copy = await save(s.page, "save-as");
        const after = await shown(s.page), disk = stored(copy);
        agree("after Save As (shown and stored agree)", disk.project, disk, after);
        agree("the Save As copy in a fresh window", disk.project, disk, await cold(copy));
        // Rename Document, then Save: the new name is stored and shown, here and in a fresh window.
        await s.page.evaluate(() => WaffleNavHost.act("rename-document"));
        await prompt(s.page, "Rename document", "Power stage", "Rename");
        await save(s.page);
        const renamed = await shown(s.page);
        assert.ok(renamed.documents.includes("Power stage") && renamed.tree.some(r => r.startsWith("Power stage")), "the renamed document is shown: " + JSON.stringify(renamed));
        agree("after Rename Document and Save", disk.project, stored(copy), renamed);
        agree("the renamed document in a fresh window", disk.project, stored(copy), await cold(copy));
      } finally { await s.close(); }
    });
    assert.deepEqual(failures, [], failures.length + " name check(s) failed (above)");
  } finally {
    await browser.close(); server.close();
    fs.rmSync(tmp, {recursive: true, force: true});
  }
});
