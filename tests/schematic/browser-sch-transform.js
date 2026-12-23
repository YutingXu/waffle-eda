"use strict";
// Rotate, mirror, nudge and align in the editor: each kind of schematic object, wired, as a selection, in a drag, in
// Move object and on the cursor from Duplicate. Pins keep their nets, but Move object leaves the attached wires where
// they are; a gesture is one undo step, Escape restores the sheet, locks refuse, and a command that changes nothing
// says why. The geometry is in sch-transform.cjs.
// Run: node tests/schematic/browser-sch-transform.js (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict"), path = require("node:path");
const {pathToFileURL} = require("node:url");
const G = 2.54, at = (x, y) => [x * G, y * G];
const DEF = {id:"r", name:"R", prefix:"R", value:"", symbol:{pins:[{number:"1", name:"1", x:-2 * G, y:0}, {number:"2", name:"2", x:2 * G, y:0}],
  shapes:[{kind:"path", points:[[-G, -1], [G, -1], [G, 1], [-G, 1]], closed:true}]}, footprint:{pads:[], shapes:[]}};
const part = (id, x, y) => ({id, kind:"part", def:"r", ref:"R" + id, value:"", link:id, x:x * G, y:y * G, pinNets:{}});
const point = (kind, rest) => ({id:"a", kind, x:8 * G, y:8 * G, ...rest}), box = {w:8 * G, h:6 * G};
const entry = (id, side, offset) => ({id, name:id.toUpperCase(), side, offset:offset * G, io:"input"});
// Each kind at (8, 8), and what leaves it as it is.
const KINDS = {
  part:[part("a", 8, 8)], power:[point("power", {text:"GND", style:"gnd", direction:3, showName:true}), /mirror-x/],
  port:[point("port", {text:"IO", io:"input", angle:0}), /mirror-y/], netlabel:[point("netlabel", {text:"SIG"}), /mirror/],
  busentry:[point("busentry", {angle:0})], junction:[point("junction"), /mirror|rotate/],
  sheetsymbol:[point("sheetsymbol", {...box, name:"CPU", sheet:"", entries:[entry("in", "left", 1), entry("out", "right", 2)]})],
  harnessconnector:[point("harnessconnector", {...box, harnessType:"SPI", side:"right", entries:[entry("clk", "left", 1), entry("cs", "left", 2)]})],
  wire:[{id:"a", kind:"wire", points:[at(8, 8), at(12, 8), at(12, 10)]}], graphic:[{id:"a", kind:"graphic", points:[at(8, 8), at(12, 8), at(12, 10)]}],
  textframe:[point("textframe", {...box, text:"Text"}), /mirror|rotate/], compilemask:[{...point("compilemask", box), x:60 * G}, /mirror/],
};
// Menu commands, and the keys of the Altium key set.
const ACTIONS = {rotate:null, "rotate back":"Space", "mirror-x":null, "mirror-y":null, nudge:"Control+ArrowRight", "align-top":null};

module.exports = async function transform(browser) {
  const page = await browser.newPage({viewport:{width:1440, height:900}, reducedMotion:"reduce"}), errors = [], failures = [];
  page.on("pageerror", e => errors.push(e.message));
  let what = "", checks = 0;
  const check = (ok, text) => {checks++; if (!ok) failures.push(what + ": " + text);};
  try {
    await page.addInitScript(() => localStorage.setItem("atrium.prefs", JSON.stringify({format:"atrium-prefs", version:1, values:{"general.startPage":"never"}})));
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    await page.evaluate(() => WaffleLazy.need(["WaffleSchPlace", "WaffleSchHarness", "WafflePastePlan", "WaffleGuides", "WafflePCBEdit", "WaffleSchObjectTools", "WaffleWireEdit", "WaffleKeymapPresets"]));
    await page.evaluate(() => WaffleKeymap.setPreset("altium"));
    const open = (items, ids) => page.evaluate(async ({items, ids, def, grid}) => {
      const h = WaffleNavHost, p = Waffle.project("Transform", [def]), doc = p.documents.find(d => d.kind === "schematic");
      doc.grid = grid; doc.items = items;
      // A wire from each contact to a pin of its own.
      const defs = new Map([[def.id, def]]), a = items.find(i => i.id === "a");
      if (a.kind !== "junction") Waffle.terminalContacts(a, defs).forEach(([x, y], n) => {
        const column = (x / grid < 10 ? 4 - n : 22 + n) * grid, row = (24 + 3 * n) * grid;
        items.push({id:"w" + n, kind:"wire", points:[[x, y], ...a.kind === "netlabel" ? [[x, row]] : [[column, y], [column, row]], [26 * grid, row]]},
          {...items.find(i => i.id === "ruler"), id:"t" + n, ref:"RT" + n, link:"t" + n, x:28 * grid, y:row});
      });
      await h.openProject(p); await h.selectDocument(doc.id);
      h.zoomTo([-10 * grid, -12 * grid, 75 * grid, 40 * grid], {margin:.02});
      for (let held = 0; held < 2; held++) {h.select(ids, ids[0]); await new Promise(done => setTimeout(done, 40)); if (h.selection().length !== ids.length) held = -1;}
      h.canvas().focus(); h.info("--");
    }, {items, ids, def:DEF, grid:G});
    // The sheet, its pins grouped by net, the undo steps and the status. No angle and 0° are the same.
    const state = () => page.evaluate(() => {
      const h = WaffleNavHost, doc = h.doc(), c = Waffle.connectivity(doc, h.defs()), nets = {};
      for (const i of doc.items) if (i.kind === "part") for (const pin of Waffle.pins(i, h.defs().get(i.def), "schematic")) {
        const net = c.byPin.get(i.id + "/" + pin.number);
        if (net) (nets[net] ??= []).push(i.id + "/" + pin.number);
      }
      return {items:JSON.stringify(doc.items, (key, v) => key === "angle" && !v ? undefined : typeof v === "number" ? +v.toFixed(4) : v), count:doc.items.length,
        nets:JSON.stringify(Object.values(nets).filter(pins => pins.length > 1).map(pins => pins.sort().join(" ")).sort()),
        steps:h.undoSteps().history.length, status:document.querySelector("#status").textContent};
    });
    const act = async action => {
      if (ACTIONS[action]) await page.keyboard.press(ACTIONS[action]); else await page.evaluate(action => {WaffleNavHost.act(action);}, action);
      await page.waitForTimeout(40);
    };
    const move = async (p, steps = 3) => {
      const [x, y] = await page.evaluate(p => {const r = WaffleNavHost.canvas().getBoundingClientRect(), s = WaffleNavHost.view().worldToScreen(p); return [r.left + s[0], r.top + s[1]];}, p);
      await page.mouse.move(x, y, {steps});
    };
    const click = async p => {await move(p); await page.mouse.down(); await page.mouse.up(); await page.waitForTimeout(60);};
    const grab = () => page.evaluate(() => {
      const h = WaffleNavHost, i = h.doc().items.find(i => i.id === "a"), q = i.points ? i.points[0].map((v, k) => (v + i.points[1][k]) / 2) : i.w ? [i.x + i.w / 4, i.y + .05] : [i.x, i.y];
      for (let r = 0; r < 6; r += .25) for (let t = 0; t < 16; t++) {
        const p = [q[0] + r * Math.cos(t / 8 * Math.PI), q[1] + r * Math.sin(t / 8 * Math.PI)];
        if (h.hitAt(p)?.id === "a") return p;
      }
      throw Error("nothing to press");
    });
    const HOLD = {
      drag:async p => {await move(p); await page.mouse.down(); await move([p[0] + 2 * G, p[1] - 3 * G], 5);},
      "Move object":async p => {await act("move-object"); await click(p); await move([p[0] + 2 * G, p[1] - 3 * G], 5);},
    };
    for (const [kind, [item, unchanged]] of Object.entries(KINDS)) {
      const items = () => [{...item}, part("ruler", 34, 1)];
      for (const action of Object.keys(ACTIONS)) {
        what = kind + ", " + action + " on a selection";
        await open(items(), action === "align-top" ? ["a", "ruler"] : ["a"]);
        const start = await state();
        await act(action);
        const after = await state(), same = unchanged?.test(action) || action === "align-top" && ["wire", "junction"].includes(kind);
        check(after.nets === start.nets, "nets " + start.nets + " became " + after.nets);
        check((after.items === start.items) === !!same, same ? "changed" : "did nothing, status " + after.status);
        check(after.steps - start.steps === (same ? 0 : 1), after.steps - start.steps + " undo steps");
        // (Space pans when nothing would turn.)
        if (same) check(action === "rotate back" || after.status !== "--" && !/^1 /.test(after.status), "says " + after.status);
        else {await act("undo"); check((await state()).items === start.items, "undo does not restore the sheet");}
        if (action === "align-top") continue;

        what = kind + ", " + action + " on a locked selection";
        await open(items().map(i => i.id === "a" ? {...i, locked:true} : i), ["a"]);
        const locked = await state();
        await act(action);
        const held = await state();
        check(held.items === locked.items && held.steps === locked.steps, "changed");
        check(/locked/i.test(held.status) || same && action === "rotate back", "says " + held.status);

        // A nudge doesn't act on what is held; browser-sch-one-change.js checks a command given during a drag.
        if (action === "nudge") continue;
        for (const [gesture, hold] of Object.entries(HOLD)) {
          what = kind + ", " + action + " in " + gesture;
          await open(items(), ["a"]);
          const start = await state(), p = await grab(), to = [p[0] + 2 * G, p[1] - 3 * G];
          const drop = async () => {if (gesture === "drag") {await page.mouse.up(); await page.waitForTimeout(60);} else await click(to);};
          await hold(p); await drop();
          const plain = await state();
          await open(items(), ["a"]);
          await hold(p); await act(action);
          const status = (await state()).status;
          await drop();
          const after = await state();
          const wires = s => JSON.stringify(JSON.parse(s.items).filter(i => /^w\d/.test(i.id)));
          if (gesture === "drag") check(after.nets === start.nets, "nets " + start.nets + " became " + after.nets);
          else check(wires(after) === wires(start), "the attached wires moved");
          check(after.items !== start.items, "did not move");
          // A dragged wire slides by the segment pressed, which has no turn.
          const acts = !unchanged?.test(action) && !(kind === "wire" && gesture === "drag");
          check((after.items !== plain.items) === acts, acts ? "did not turn" : "changed more than the move");
          if (!acts) check(action === "rotate back" || status !== "--" && !/^1 /.test(status), "says " + status);
          check(after.steps - start.steps === 1, after.steps - start.steps + " undo steps");
          await act("undo");
          check((await state()).items === start.items, "undo does not restore the sheet");
          if (action !== "rotate" && action !== "mirror-x") continue;
          await open(items(), ["a"]);
          await hold(p); await act(action); await page.keyboard.press("Escape"); await page.mouse.up(); await page.waitForTimeout(40);
          const cancelled = await state();
          check(cancelled.items === start.items && cancelled.steps === start.steps, "Escape does not restore the sheet");
          await page.keyboard.press("Escape");
        }
        what = kind + ", " + action + " on the cursor";
        const pasted = async turn => {
          await open(items(), ["a"]);
          await move(at(45, 20)); await act("duplicate");
          await page.waitForFunction(() => WaffleNavHost.tool() === "paste");
          if (turn) await act(action);
          await click(at(50, 20)); await page.keyboard.press("Escape");
          return page.evaluate(() => WaffleNavHost.doc().items.at(-1)).then(i => JSON.stringify({...i, id:0, link:0, ref:0, angle:i.angle || 0}));
        };
        const copy = await pasted(false), before = await state(), turned = await pasted(true), placed = await state();
        // The held point is the centre, so a box lands on its other side.
        const stays = unchanged?.test(action) && !(item.w && /mirror/.test(action));
        check((copy !== turned) === !stays, stays ? "changed" : "did not turn");
        check(placed.count === before.count && placed.steps === before.steps, "does not place as without it");
        check(placed.nets === before.nets, "nets " + before.nets + " became " + placed.nets);
      }
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(failures, [], failures.length + " of " + checks + " checks failed");
    console.log("PASS schematic transforms in the editor: " + Object.keys(KINDS).length + " kinds x selection, locked, drag, Move object and Duplicate, " + checks + " checks");
  } finally {await page.close();}
};
if (require.main === module) (async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch({channel:"chrome"});
  try {await module.exports(browser);} finally {await browser.close();}
})().catch(error => {console.error(error.message); process.exitCode = 1;});
