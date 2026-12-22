"use strict";
// Every registered command, run at rest with everything selected, on a board and on a sheet: one that changes the
// design at once says so in its registry row (keymap.js edits), which is what ends a live operation before it runs
// (editor.js ready). A new command that edits without the field fails here. (An extension's command runs itself.)
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

// These leave the project or the page, or go through its history.
const LEAVES = /^(?:new|open|save|close|import|export|print|fab|exit|undo|redo|next-project|prev-project|reopen|add-existing|reload|reveal|start-page|tutorial|share)(?:-|$)/;

module.exports = async function commandEdits(browser) {
  let page;
  const load = async () => {
    await page?.close();
    page = await browser.newPage({viewport:{width:1440, height:900}, reducedMotion:"reduce"});
    await page.addInitScript(() => localStorage.setItem("atrium.prefs", JSON.stringify({format:"atrium-prefs", version:1, values:{"general.startPage":"never", "routing.suggest":false, "routing.livePours":false}})));
    page.on("dialog", d => d.dismiss().catch(() => {}));
    page.on("popup", p => p.close().catch(() => {}));
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    await page.evaluate(() => WaffleLazy.need(["WafflePolygonPour", "WafflePCBDrawUI", "WafflePCBEdit", "WaffleRouter", "WaffleKeymapPresets", "WaffleSchPlace", "WaffleSchObjects", "WaffleSchChannels", "WaffleUndoStore"].filter(n => WaffleLazy.modules().includes(n))));
  };
  const run = (kind, action) => page.evaluate(async ([kind, action]) => {
    const h = WaffleNavHost, K = WaffleKeymap, wait = ms => new Promise(r => setTimeout(r, ms));
    const pads = [1, 2].map(n => ({number:String(n), name:String(n), x:n * 2, y:0, w:1, h:1, shape:"rect", layer:"Top"}));
    const def = {id:"r", name:"R", category:"R", prefix:"R", value:"1k", symbol:{pins:pads.map(p => ({number:p.number, name:p.name, x:p.x * 5 - 15, y:0})), shapes:[]}, footprint:{pads, shapes:[]}};
    const part = (id, x, y) => ({id, kind:"part", def:"r", ref:id.toUpperCase(), value:"1k", x, y, angle:0, layer:"Top", ...(kind === "pcb" ? {pinNets:{1:"A", 2:"B"}} : {})});
    const items = kind === "pcb" ? [part("r1", 10, 10), part("r2", 20.3, 12.2), {id:"v", kind:"via", x:40, y:20, diameter:1, drill:.5, layer:"Multi", net:"A"}, {id:"v2", kind:"via", x:45.2, y:24, diameter:1, drill:.5, layer:"Multi", net:"A"},
      {id:"t", kind:"track", layer:"Top", width:.2, net:"A", points:[[12, 10], [22.3, 12.2]]}, {id:"p", kind:"polygon", layer:"Top", net:"GND", points:[[30, 2], [40, 2], [40, 12], [30, 12]], closed:true, clearance:.2},
      {id:"p2", kind:"polygon", layer:"Top", net:"GND", points:[[38, 4], [50, 4], [50, 14], [38, 14]], closed:true, clearance:.2}]
      : [part("r1", 20, 20), part("r2", 40, 27.5), part("r3", 60, 22.5), {id:"w", kind:"wire", points:[[25, 20], [35, 20]]}, {id:"n", kind:"netlabel", text:"N", x:30, y:20}];
    const p = Waffle.project("Sweep", [def]), d = p.documents.find(d => d.kind === kind);
    d.grid = .5; if (kind === "pcb") {d.outline = [[0, 0], [60, 0], [60, 40], [0, 40]]; d.rooms = [{id:"room", name:"Room", points:[[5, 5], [28, 5], [28, 18], [5, 18]]}];} d.items = items;
    if (kind === "pcb") WafflePolygonPour.apply(d, new Map([["r", def]]), {project:p});  // (a stale pour is refilled in the background, under any command)
    await h.replaceProject(p, {force:true, copy:true}); h.selectDocument(d.id);
    const need = WaffleLazy.forAction(action, kind); if (need) await WaffleLazy.need(need).catch(() => {});
    for (let k = 0; k < 20; k++) { h.select(items.map(i => i.id), items[0].id); await wait(15); if (k && h.selection().length === items.length) break; }
    h.canvas().focus();
    const depth = h.undoSteps().history.length, c = K.commands().find(c => c.action === action);
    let error = ""; try { h.executeKey(c.action, c.param); } catch (e) { error = e.message; }
    await wait(90);
    const edited = h.project().id === p.id && h.undoSteps().history.length > depth, said = document.querySelector("#status").textContent;
    document.querySelectorAll("dialog[open]").forEach(d => d.close()); h.act("view-2d"); h.setTool("select");
    return {edited, edits:K.edits(action), said, error};
  }, [kind, action]);
  const missing = [], seen = new Set(); let ran = 0;
  for (const kind of ["pcb", "schematic"]) {
    await load();
    const other = kind === "pcb" ? "schematic" : "pcb";
    const actions = await page.evaluate(other => [...new Set(WaffleKeymap.commands().filter(c => !c.run && !c.focus && !new RegExp("^" + other + "\\b").test(c.when || "")).map(c => c.action))], other);
    for (const action of actions) {
      if (LEAVES.test(action) || process.env.COMMAND_EDITS_ONLY && !new RegExp(process.env.COMMAND_EDITS_ONLY).test(action)) continue;
      if (process.env.COMMAND_EDITS_LOG) console.log(kind, action);
      let timer; const r = await Promise.race([run(kind, action), new Promise(done => { timer = setTimeout(done, 15000, null); })]); clearTimeout(timer);
      if (!r) { missing.push(kind + " " + action + ": did not return"); continue; }
      ran++; if (r.edited && r.edits) seen.add(action);
      if (r.edited && !r.edits) missing.push(kind + " " + action + ": " + r.said);
    }
    assert.ok(process.env.COMMAND_EDITS_ONLY || (await run(kind, "delete")).edited, "control: after the last command of the " + kind + " sweep, Delete still edits");
  }
  await page.close();
  assert.deepEqual(missing, [], "commands that change the design without an edits field in their registry row");
  assert.ok(process.env.COMMAND_EDITS_ONLY || ["delete", "align-left", "mirror-x", "unroute-all", "grid-next"].every(a => seen.has(a)), "control: commands that edit are seen to: " + [...seen].join(" "));
  console.log("PASS command edits: " + ran + " commands run, " + seen.size + " seen to edit, all declared");
};

if (require.main === module) {
  require("../support/standalone-chromium.cjs")(
    () => process.env.CHROME ? {executablePath:process.env.CHROME} : {channel:"chrome"},
    browser => module.exports(browser),
    error => {console.error(error.message); process.exitCode = 1;});
}
