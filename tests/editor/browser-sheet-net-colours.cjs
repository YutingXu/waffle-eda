"use strict";
// Net colours on schematics in the editor: the Nets panel sets one, every sheet shows it under the net's wires, F5 hides
// and shows them, an edit of the connections moves them, and each change is one undo step.
// node tests/editor/browser-sheet-net-colours.cjs
const assert = require("node:assert/strict");
const path = require("node:path");
const {pathToFileURL} = require("node:url");

async function sheetNetColours(browser) {
  const page = await browser.newPage({viewport:{width:1280, height:880}, reducedMotion:"reduce"}), errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.setDefaultTimeout(10000);
  // The colour half a millimetre beside a wire (its band is wider, the wire is not), once it is the one expected (null: none, the paper or its grid).
  const beside = async (point, expected, step) => {
    const read = () => page.evaluate(([x, y]) => {
      const host = WaffleNavHost, canvas = host.canvas(), r = canvas.getBoundingClientRect(), [sx, sy] = host.view().worldToScreen([x, y + .4]), k = canvas.width / r.width;
      const one = Object.assign(document.createElement("canvas"), {width:1, height:1}).getContext("2d");
      one.drawImage(canvas, Math.round(sx * k), Math.round(sy * k), 1, 1, 0, 0, 1, 1);
      return "#" + [...one.getImageData(0, 0, 1, 1).data].slice(0, 3).map(v => v.toString(16).padStart(2, "0")).join("").replace(/^(..)\1\1$/, "");
    }, point);
    let seen;
    for (const until = Date.now() + 5000; Date.now() < until; await page.waitForTimeout(40)) if ((seen = await read()) === (expected ?? "#")) return;
    assert.equal(seen, expected ?? "#", step);
  };
  const stored = () => page.evaluate(() => WaffleNavHost.project().netColors ?? null);
  const sheet = name => page.evaluate(name => { const H = WaffleNavHost; H.selectDocument(H.project().documents.find(d => d.name === name).id); H.zoomTo([-5, -15, 65, 35]); }, name);
  const pick = (net, value, type) => page.evaluate(([net, value, type]) => {
    const row = [...document.querySelectorAll(".panel-nets tr[data-r]")].find(tr => tr.querySelector(".nets-col-name").textContent === net), picker = document.querySelector(".nets-picker");
    picker.click = () => {};  // (the system's own colour window)
    row.querySelector(".nets-swatch").click();
    picker.value = value; picker.dispatchEvent(new Event(type));
  }, [net, value, type]);
  try {
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.locator("dialog.sp-dialog[open] [data-start-action=demo]").click();
    await page.evaluate(async () => {
      const host = WaffleNavHost, project = Waffle.project("Net colours", []), one = project.documents.find(d => d.kind === "schematic"), two = Waffle.sheet("schematic", "Two");
      one.name = "One"; project.documents.push(two);
      const line = (id, y, text, kind = "netlabel") => [{id, kind:"wire", points:[[0, y], [60, y]]}, kind === "power" ? {...WaffleSchObjects.make(kind, [0, y], {text}), id:id + "-name"} : {id:id + "-name", kind, x:0, y, text}];
      one.items.push(...line("gnd", 0, "GND", "power"), ...line("sig", 20, "SIG")); two.items.push(...line("gnd2", 10, "GND", "power"));
      await host.replaceProject(project, {copy:true, force:true});
      await host.prepareLaunch();
    });
    await sheet("One");
    await page.evaluate(() => WaffleNavHost.act("nets-panel"));
    await page.locator(".panel-nets .nets-col-name", {hasText:"GND"}).first().waitFor();
    assert.deepEqual(await page.evaluate(() => [...document.querySelectorAll(".panel-nets .nets-small, .panel-nets thead th")].filter(n => !n.hidden).map(n => n.textContent)),
      ["Clear colours", "Override", "Colour", "Net", "Class", "Nodes"], "what only a board has stays away");
    // While a colour is being picked it shows, and nothing is changed yet.
    await pick("GND", "#ff0000", "input"); await beside([30, 0], "#ff0000", "a colour being picked");
    assert.equal(await stored(), null);
    await pick("GND", "#6fa8dc", "change"); await beside([30, 0], "#6fa8dc", "the colour set");
    assert.deepEqual(await stored(), {GND:"#6fa8dc"});
    await sheet("Two"); await beside([30, 10], "#6fa8dc", "the other sheet of the project");
    await sheet("One"); await beside([30, 0], "#6fa8dc", "back on the first sheet");
    // F5 is the same switch as on a board.
    const off = await page.evaluate(() => { WaffleNavHost.canvas().focus(); return WaffleNetsPanel.override(); }); assert.equal(off, true);
    await page.keyboard.press("F5");
    await page.waitForFunction(() => !WaffleNetsPanel.override()); await beside([30, 0], null, "F5 hides the colours");
    await page.keyboard.press("F5"); await beside([30, 0], "#6fa8dc", "F5 shows them");
    // The band follows the connections: renaming the net takes it away, moving the wire moves it.
    const edit = fn => page.evaluate(fn => { const H = WaffleNavHost, d = H.doc(), item = id => d.items.find(i => i.id === id); H.edit(() => new Function("item", fn)(item)); }, fn);
    await edit('item("sig-name").text = "GND"'); await beside([30, 20], "#6fa8dc", "a wire that joins the net");
    await edit('item("sig").points = [[0, 20], [60, 20], [60, 30]]'); await beside([59.6, 25], "#6fa8dc", "a wire that grows");
    await page.evaluate(() => { WaffleNavHost.act("undo"); WaffleNavHost.act("undo"); }); await beside([30, 20], null, "a wire that leaves the net");
    // One undo step each way, and Clear colours.
    await page.evaluate(() => WaffleNavHost.act("undo")); assert.equal(await stored(), null); await beside([30, 0], null, "undone");
    await page.evaluate(() => WaffleNavHost.act("redo")); assert.deepEqual(await stored(), {GND:"#6fa8dc"}); await beside([30, 0], "#6fa8dc", "redone");
    // The colour goes where its picker was opened, whatever document is open by then, and Clear colours ends a picking.
    await pick("SIG", "#00aa00", "input"); await beside([30, 20], "#00aa00", "another colour being picked");
    await page.evaluate(() => { const H = WaffleNavHost; H.selectDocument(H.project().documents.find(d => d.kind === "pcb").id); const p = document.querySelector(".nets-picker"); p.value = "#00aa00"; p.dispatchEvent(new Event("change")); });
    assert.deepEqual(await stored(), {GND:"#6fa8dc", SIG:"#00aa00"});
    assert.equal(await page.evaluate(() => WaffleNavHost.doc().kind === "pcb" && !WaffleNavHost.doc().netColors), true);
    await sheet("One"); await beside([30, 20], "#00aa00", "the sheet it was picked on");
    await pick("SIG", "#ff00ff", "input"); await beside([30, 20], "#ff00ff", "picked again");
    await page.locator(".panel-nets button", {hasText:"Clear colours"}).click(); assert.equal(await stored(), null); await beside([30, 20], null, "cleared");
    // Another project that opens meanwhile is left alone.
    await pick("SIG", "#ff00ff", "input");
    await page.evaluate(async () => { await WaffleNavHost.replaceProject(Waffle.project("Another", []), {copy:true, force:true}); const p = document.querySelector(".nets-picker"); p.value = "#ff00ff"; p.dispatchEvent(new Event("change")); });
    assert.equal(await stored(), null); assert.equal(await page.evaluate(() => WaffleNavHost.project().documents.some(d => d.netColors)), false);
    assert.deepEqual(errors, []);
    console.log("PASS net colours on schematics: picking, every sheet, F5, edits of the connections, undo and Clear colours");
  } finally {await page.close();}
}

if (require.main === module)
  require("../support/standalone-chromium.cjs")({channel:"chrome"}, sheetNetColours, error => {console.error(error); process.exitCode = 1;});
module.exports = sheetNetColours;
