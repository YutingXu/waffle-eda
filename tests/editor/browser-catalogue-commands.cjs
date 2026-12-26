"use strict";
// Every command of the command catalogue as Quick Search and a bound key run it, with every feature on, in a project
// with a bare board, in one with slides, and in one whose slides and saved views lost what they show (editor-command-host.js, sync):
//   1. one that Quick Search offers acts or says why not: a file, a dialog, another view, a recording, or a message of its own;
//   2. one it does not offer changes nothing and says so when a key runs it;
//   3. a file that an output command writes is of a type that the three desktop hosts save.
// Run: node tests/editor/browser-catalogue-commands.cjs (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path");
const S = require("../support/docs-family-ui.cjs");

// The export types of each desktop host, read from its source; its Gerber layers g1 to g30 are made in a loop.
const hostTypes = Object.entries({
  "macos/main.swift":/exchangeOutputs: Set<String> = \{([^}]*?)\]\)/, "windows/src/Core/Policy.cs":/HashSet<string> Outputs\(\)\s*\{([^}]*?)\);/,
  "linux/waffle.py":/ exchange = \{([^}]*)\}[^]*? exchange_outputs = exchange \| \{([^}]*)\}/
}).map(([file, list]) => {
  const found = list.exec(fs.readFileSync(path.join(__dirname, "../../native", file), "utf8"));
  return [...found.slice(1).join().matchAll(/"\.?([\w-]+)"/g)].map(m => m[1]).sort();
});

// Runs every output command, in each of its formats, and returns the names it gives the host's export.
const outputNames = (page, board) => page.evaluate(async board => {
  const H = WaffleNavHost, p = H.project(), names = {}, id = "00000000-0000-7000-8000-000000000001";
  await WaffleLazy.need(["WaffleDatasheets", "WaffleSchObjects"]);
  const sheet = p.documents.find(d => d.items.some(WaffleSchObjects.isFrame)), frame = sheet.items.find(WaffleSchObjects.isFrame);
  p.documents.push(board);
  p.datasheets = [{id, title:"Sheet", sha256:"0".repeat(64), byteLength:1}];
  globalThis.WaffleDatasheets = {...WaffleDatasheets, loadFor:() => null, createReader:() => ({snip:async () => ({png:new Uint8Array(1)}), close() {}})};
  const args = {
    "datasheets.snip":{id, page:1, region:[0, 0, 1, 1]},
    "macros.export":{macro:{id, format:"waffle-macro", version:1, name:"Rules", alias:"rules", parameters:[], steps:[{id, command:"butter.macros.check-design-rules", args:{}}]}},
    "drop.export-frame":{documentId:sheet.id, frameId:frame.id},
    "drop.export-selection":{documentId:sheet.id, objectIds:[frame.id]}
  };
  for (const {feature, commands} of Object.values(WaffleButterCatalog)) for (const spec of commands.filter(c => c.kind === "output")) {
    const command = feature + "." + spec.id, written = names[command] = [];
    WaffleIO.exportFile = async name => { written.push(name); return true; };
    for (const format of spec.properties.format?.enum ?? [null])
      await WaffleButterEditor.apply("butter." + command, {...args[command], ...(format && {format})}).catch(e => written.push(e.message));
  }
  return names;
}, board);

module.exports = async function catalogueCommands(browser) {
  const page = await S.editor(browser), files = [], offered = new Set();
  let board;
  page.on("download", file => files.push(file.suggestedFilename()));
  try {
    for (const round of ["with a bare board", "with slides", "with the sources gone"]) {
      const bare = round === "with a bare board";
      if (round === "with the sources gone") await page.evaluate(async () => {
        const p = Waffle.clone(WaffleNavHost.project()), missing = "018cc251-f400-7000-8000-000000000004";
        for (const view of p.savedViews ||= []) view.documentId = missing;
        for (const {source} of p.slides) if (source.kind === "frame") source.frameId = missing;
        if (!p.savedViews.length || !p.slides.length) throw Error("control: saved views and slides");
        await WaffleNavHost.replaceProject(p, {force:true, dirty:false});
      });
      else if (!bare) await S.slidesProject(page);
      else board = await page.evaluate(() => Object.assign(WaffleNavHost.project().documents.find(d => d.kind === "pcb"), {outline:[[0, 0], [20, 0], [20, 20], [0, 20]]})); // (a board to put out)
      await S.enable(page, await page.evaluate(() => Object.keys(WaffleButterCatalog)));
      const rows = await page.evaluate(() => Object.values(WaffleButterCatalog).flatMap(({feature, commands}) => commands.flatMap(({id, title}) => {
        const command = WaffleKeymap.command("butter." + feature + "." + id);
        return command ? [{id:command.id, title, offered:command.palette !== false}] : [];
      })));
      assert.ok(rows.length > 60, "control: " + rows.length + " catalogue commands are registered");
      const bad = [];
      for (const [k, {id, title, offered:shown}] of rows.entries()) {
        const before = files.length;
        await page.evaluate(([id, k]) => {
          const H = WaffleNavHost, seen = () => JSON.stringify([H.currentId(), H.view()?.camera?.(), !!document.querySelector(".intel-recording"), document.querySelectorAll("dialog[open]").length]);
          for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
          H.view()?.restoreCamera?.({...H.view().camera(), cx:-500 - k, cy:-500});
          H.info("-");
          const was = [seen(), JSON.stringify(H.project())];
          globalThis.catalogueAnswer = () => ({said:document.querySelector("#status").textContent, acted:seen() !== was[0], edited:JSON.stringify(H.project()) !== was[1]});
          WaffleKeymap.command(id).run();
        }, [id, k]);
        const answer = () => page.evaluate(() => catalogueAnswer()), spoke = a => a.said !== "-";
        let got = await answer();
        for (const end = Date.now() + 10000; Date.now() < end && !spoke(got) && !got.acted && files.length === before; got = await answer()) await page.waitForTimeout(50);
        await page.waitForTimeout(100); got = await answer(); // (a later message must not cover the answer)
        if (shown) offered.add(id);
        const own = spoke(got) && !got.said.startsWith(title + " · ");
        if (spoke(got) && !own || !(own || shown && (got.acted || files.length > before))) bad.push(id + ": " + JSON.stringify(got));
        if (!shown && (got.acted || got.edited || files.length > before)) bad.push(id + " is not offered and acted: " + JSON.stringify(got));
      }
      assert.deepEqual(bad, [], round);
    }
    for (const id of ["butter.odb.export", "butter.slides.export-pdf", "butter.links.copy-link"]) assert.ok(offered.has(id), id + " is offered");
    assert.ok(files.some(name => name.endsWith(".tgz")) && files.some(name => name.endsWith("-Slides.pdf")), "outputs write their files: " + files);
    await S.slidesProject(page);
    const [mac, ...others] = hostTypes, outputs = await outputNames(page, board);
    assert.ok(mac.includes("pdf"), "control: the hosts' lists are read");
    for (const list of others) assert.deepEqual(list, mac, "the desktop hosts save the same types");
    assert.ok(Object.values(outputs).every(names => names.length), "every output command writes: " + JSON.stringify(outputs));
    assert.deepEqual(Object.entries(outputs).flatMap(([id, names]) => names.filter(name => !mac.includes(name.split(".").pop())).map(name => id + ": " + name)), [], "the desktop hosts save what an output command writes");
    assert.deepEqual(page.errors, []);
  } finally { await page.close(); }
  return {offered:offered.size, files:files.length};
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(() => ({headless:true, channel:"chrome"}), module.exports, e => { console.error(e); process.exit(1); });
}
