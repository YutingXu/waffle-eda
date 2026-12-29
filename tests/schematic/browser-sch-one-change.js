"use strict";
// A grouped edit on a schematic sheet is one change: one undo step, one edit announced, one live ERC pass, and one
// undo puts every object back. Then what an edit of a held or nudged selection may and may not do: another command
// during a drag outlives the drop, a nudge passes a net in its way or inserts the part, and the status says what the
// drop changed. Run: node tests/schematic/browser-sch-one-change.js (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict"), path = require("node:path");
const {pathToFileURL} = require("node:url");
const G = 2.54, near = (v, n) => Math.abs(v - n * G) < 1e-6, at = (x, y) => [x * G, y * G];
const IC = {id:"ic", name:"IC", prefix:"U", value:"", symbol:{shapes:[{kind:"path", points:[[-5, -5], [5, -5], [5, 5], [-5, 5]], closed:true}],
  pins:[[-3, -1], [-3, 1], [3, -1], [3, 1]].map(([x, y], n) => ({number:String(n + 1), name:"P" + (n + 1), x:x * G, y:y * G}))}, footprint:{pads:[], shapes:[]}};
const DEF = {id:"r", name:"R", prefix:"R", value:"", symbol:{pins:[{number:"1", name:"1", x:-2 * G, y:0}, {number:"2", name:"2", x:2 * G, y:0}],
  shapes:[{kind:"path", points:[[-G, -1], [G, -1], [G, 1], [-G, 1]], closed:true}]}, footprint:{pads:[], shapes:[]}};
const part = (id, x, y, rest) => ({id, kind:"part", def:"r", ref:id.toUpperCase(), value:"", link:id, x:x * G, y:y * G, pinNets:{}, ...rest});
const wire = (id, ...points) => ({id, kind:"wire", points:points.map(p => at(...p))});
// Three wired parts, one out of line, and a label on a wire between two of them.
const GROUP = () => [part("a", 10, 10), part("b", 20, 11), part("c", 34, 10), wire("w", [12, 10], [15, 10], [15, 11], [18, 11]), wire("v", [22, 11], [26, 11], [26, 10], [32, 10]),
  {id:"l", kind:"netlabel", x:28 * G, y:10 * G, text:"SIG"}, part("far", 30, 30), wire("u", [8, 10], [6, 10], [6, 30], [28, 30])];
const IDS = ["a", "b", "c", "w", "v", "l"], PARTS = ["a", "b", "c"];

module.exports = async function oneChange(browser) {
  const page = await browser.newPage({viewport:{width:1440, height:900}, reducedMotion:"reduce"}), errors = [], failures = [];
  page.on("pageerror", e => errors.push(e.message));
  let what = "", checks = 0;
  const check = (ok, text) => {checks++; if (!ok) failures.push(what + ": " + text);};
  try {
    await page.addInitScript(() => {
      localStorage.setItem("atrium.prefs", JSON.stringify({format:"atrium-prefs", version:1, values:{"general.startPage":"never", "general.efficiency":"never"}}));
      // Counts the live ERC passes.
      globalThis.__count = {erc:0, edits:0};
      let live;
      Object.defineProperty(globalThis, "WaffleLiveSchematic", {configurable:true, get:() => live,
        set(module) {live = Object.create(module, {check:{value(...args) {__count.erc++; return module.check(...args);}}});}});
    });
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    await page.evaluate(() => WaffleLazy.need(["WaffleSchPlace", "WaffleSchHarness", "WafflePastePlan", "WaffleGuides", "WafflePCBEdit", "WaffleSchObjectTools", "WaffleWireEdit", "WaffleERC", "WaffleLiveSchematic", "WaffleKeymapPresets", "WafflePCBList"]));
    await page.evaluate(() => {WaffleKeymap.setPreset("altium"); WaffleNavHost.on("change", d => {if (!d?.source) __count.edits++;});});
    const open = (items, ids, child) => page.evaluate(async ({items, ids, child, defs, grid}) => {
      const h = WaffleNavHost, p = Waffle.project("One change", defs), doc = p.documents.find(d => d.kind === "schematic");
      if (child) p.documents.push({...Waffle.sheet("schematic", "Child"), id:"child", items:child});
      doc.grid = grid; doc.items = items;
      await h.openProject(p); await h.selectDocument(doc.id);
      h.zoomTo([-5 * grid, -5 * grid, 70 * grid, 40 * grid], {margin:.02});
      for (let held = 0; held < 2; held++) {h.select(ids, ids[0]); await new Promise(done => setTimeout(done, 40)); if (h.selection().length !== ids.length) held = -1;}
      h.canvas().focus(); h.info("--");
    }, {items, ids, child, defs:[DEF, IC], grid:G});
    const state = () => page.evaluate(() => ({items:JSON.stringify(WaffleNavHost.doc().items), steps:WaffleNavHost.undoSteps().history.length, status:document.querySelector("#status").textContent}));
    const item = id => page.evaluate(id => WaffleNavHost.doc().items.find(i => i.id === id), id);
    const act = async action => {await page.evaluate(action => {WaffleNavHost.act(action);}, action); await page.waitForTimeout(40);};
    const nudge = (dx, dy) => page.evaluate(step => {WaffleNavHost.executeKey("nudge", step);}, [dx, dy]);
    const quiet = async () => {
      await page.waitForFunction(() => globalThis.WaffleChecks);
      for (let last = "", same = 0; same < 4;) {
        await page.waitForTimeout(80);
        const now = await page.evaluate(() => JSON.stringify(__count) + WaffleFollow.running());
        same = now === last ? same + 1 : 0; last = now;
      }
    };
    const move = async (p, steps = 4) => {
      const [x, y] = await page.evaluate(p => {const r = WaffleNavHost.canvas().getBoundingClientRect(), s = WaffleNavHost.view().worldToScreen(p); return [r.left + s[0], r.top + s[1]];}, p);
      await page.mouse.move(x, y, {steps});
    };
    const drag = async (from, to, during) => {
      await move(from); await page.mouse.down(); await move([(from[0] + to[0]) / 2, (from[1] + to[1]) / 2]);
      if (during) {await during(); await page.waitForTimeout(40);}
      await move(to); await page.mouse.up(); await page.waitForTimeout(60);
    };
    const place = async () => {await page.waitForFunction(() => WaffleNavHost.tool() === "paste"); await move(at(40, 22)); await page.mouse.down(); await page.mouse.up(); await page.keyboard.press("Escape");};
    const row = label => page.locator(`#inspector [aria-label^="${label}"]:visible`).first();
    const fill = async (label, value) => {await row(label).fill(value); await row(label).press("Enter"); await page.waitForTimeout(40);};
    const vertex = async (label, value) => {
      const more = page.locator("#inspector details").filter({has:page.locator("summary", {hasText:"Vertices"})});
      if (!await more.evaluate(d => d.open)) await more.locator("summary").click();
      await fill(label, value);
    };
    const list = async (column, value) => {
      await page.evaluate(() => WafflePCBList.open({scope:"selection"}));
      await page.locator('.pl-panel [aria-label="Field to set"]').selectOption(column);
      await page.locator('.pl-panel [aria-label="New value"]').fill(value);
      await page.locator(".pl-apply").click();
      await page.evaluate(() => WafflePCBList.toggle(false));
    };
    const EDITS = {
      "typed rotation":[["a"], () => row("Rotation (").selectOption("90")], "typed Y":[["b"], () => fill("Y (", String(14 * G))], "typed mirror":[["a"], () => row("Mirrored").click()],
      "typed vertex":[["w"], () => vertex("X2", String(16 * G))], "Y of three in the List":[PARTS, () => list("y", String(14 * G))],
      rotate:[IDS, () => act("rotate")], mirror:[IDS, () => act("mirror-x")], "align-bottom":[PARTS, () => act("align-bottom")], "distribute-h":[PARTS, () => act("distribute-h")],
      nudge:[IDS, () => nudge(0, 1)], drag:[IDS, () => drag(at(10, 10), at(13, 14))], "drag with a turn":[IDS, () => drag(at(10, 10), at(13, 14), () => page.keyboard.press("Space"))],
      delete:[IDS, () => act("delete")], duplicate:[IDS, async () => {await act("duplicate"); await place();}],
      paste:[IDS, async () => {await act("copy"); await act("paste"); await place();}],
    };
    for (const [name, [ids, run]] of Object.entries(EDITS)) {
      what = name;
      await open(GROUP(), ids); await quiet();
      const start = await state();
      await page.evaluate(() => {__count.erc = __count.edits = 0;});
      await run(); await quiet();
      const after = await state(), {erc, edits} = await page.evaluate(() => __count);
      check(after.items !== start.items, "did nothing, status " + after.status);
      check(after.steps - start.steps === 1, after.steps - start.steps + " undo steps");
      check(edits === 1, edits + " edits announced");
      check(erc === 1, erc + " live ERC passes");
      await act("undo");
      check((await state()).items === start.items, "one undo does not restore the sheet");
    }

    // Another command during a drag: the drop keeps what it did.
    what = "lock during a drag";
    await open([part("a", 10, 10), part("b", 20, 10)], ["a", "b"]);
    await drag(at(10, 10), at(13, 14), () => act("lock"));
    for (const id of ["a", "b"]) check((await item(id)).locked, id + " is no longer locked");
    for (const command of ["copy", "nudge"]) {
      what = command + " during a drag";
      await open([part("a", 10, 10)], ["a"]);
      await drag(at(10, 10), at(13, 14), () => command === "nudge" ? nudge(1, 0) : act(command));
      check(!/cancel the move/.test((await state()).status), "is refused: " + (await state()).status);
    }

    what = "align with one part blocked";
    // b's own pins would land on the wire in the line of the other two.
    await open([part("a", 10, 10), part("b", 20, 14), part("c", 30, 12), wire("x", [17, 10], [23, 10])], PARTS);
    await act("align-top");
    let after = await state();
    check((await item("c")).y === 10 * G && (await item("b")).y === 14 * G, "b and c are at " + (await item("b")).y / G + " and " + (await item("c")).y / G);
    check(/^1 object moved, B left in place: B.1 and B.2 would be joined\.$/.test(after.status), "says " + after.status);
    check(after.steps === 1, after.steps + " undo steps");

    what = "a typed place on another net";
    await open([part("a", 10, 10), part("b", 10, 20), wire("w", [12, 10], [20, 10]), wire("x", [12, 20], [20, 20])], ["a"]);
    await fill("Y (", String(20 * G));
    after = await state();
    check(after.steps === 0 && (await item("a")).y === 10 * G, after.steps + " undo steps, a is at " + (await item("a")).y / G);
    check(/^Nothing moved: .*would be joined\.$/.test(after.status), "says " + after.status);
    check(+(await row("Y (").inputValue()) === 10 * G, "the field shows " + await row("Y (").inputValue());

    // A box's size grip, dragged: its wires follow, and a contact of it does not reach the pin of e.
    const entries = (side, ...list) => list.map(([id, offset]) => ({id, name:id.toUpperCase(), side, offset:offset * G, io:"unspecified"}));
    const BOXES = {
      sheetsymbol:{name:"S", sheet:"child", entries:entries("right", ["r", 2], ["q", 6])},
      harnessconnector:{harnessType:"SPI", side:"left", offset:4 * G, entries:entries("right", ["r", 2], ["q", 6])},
    };
    const boxed = kind => [{id:"s", kind, x:10 * G, y:10 * G, w:10 * G, h:8 * G, ...BOXES[kind]}, part("b", 32, 12), wire("w", [20, 12], [30, 12]), part("e", 25, 18, {angle:90})];
    for (const kind of Object.keys(BOXES)) for (const [to, refused] of [[25, true], [23, false]]) {
      what = "the size grip of a " + kind + (refused ? " onto another net" : "");
      await open(boxed(kind), ["s"]);
      const start = await state();
      await drag(at(20, 14), at(to, 14));
      after = await state();
      if (refused) check(after.items === start.items && after.steps === 0 && /^Not moved: .* would be joined\.$/.test(after.status), after.steps + " undo steps, says " + after.status);
      else {
        check(after.steps === 1 && near((await item("s")).w, to - 10) && near((await item("w")).points[0][0], to), after.steps + " undo steps, says " + after.status + ": " + after.items);
        await act("undo"); check((await state()).items === start.items, "undo does not restore the sheet");
      }
    }

    // A dialog whose edit is refused says why, and stays as the user set it to adjust and try again.
    const port = {id:"p", kind:"port", x:0, y:0, text:"AN_ENTRY_WITH_A_LONG_NAME", io:"input"}, dialog = page.locator("dialog[open]");
    const grown = await page.evaluate(({box, name}) => 10 + WaffleSchObjects.fitSymbol({...box, entries:[...box.entries, {id:"n", name, side:"left", offset:5.08, io:"input"}]}).w / 2.54, {box:boxed("sheetsymbol")[0], name:port.text});
    const DIALOGS = {
      "sch-sync-entries":["Apply changes", {"Action for R":"skip", "Action for Q":"skip"}],
      "sch-smart-paste":["Paste", {"Paste as":"sheetentries"}],
    };
    for (const [command, [button, set]] of Object.entries(DIALOGS)) {
      what = command + " refused";
      await open([...boxed("sheetsymbol").slice(0, 3), part("e", grown, 18, {angle:90}), port], ["p"], [port]);
      await act("copy"); await page.evaluate(() => WaffleNavHost.select(["s"], "s")); await act(command);
      for (const [label, value] of Object.entries(set)) await dialog.getByLabel(label, {exact:true}).selectOption(value);
      const start = await state(), chosen = () => dialog.locator("select").evaluateAll(all => all.map(s => s.value)), was = await chosen();
      await dialog.getByRole("button", {name:button, exact:true}).click(); await page.waitForTimeout(60);
      after = await state();
      check(after.items === start.items && after.steps === start.steps, "changes the sheet");
      check(/Nothing moved: .* would be joined\./.test(await dialog.innerText()), "says " + await dialog.innerText());
      check(String(await chosen()) === String(was), "the choices " + was + " became " + await chosen());
      await dialog.getByRole("button", {name:"Cancel", exact:true}).click();
    }

    what = "a typed vertex where wires meet";
    await open([part("a", 10, 10), part("b", 24, 10), part("c", 17, 20, {angle:90}), wire("w", [12, 10], [17, 10]), wire("x", [17, 10], [22, 10]), wire("y", [17, 10], [17, 18]),
      {id:"j", kind:"junction", auto:true, x:17 * G, y:10 * G}], ["w"]);
    const joins = () => page.evaluate(() => {const h = WaffleNavHost, c = Waffle.connectivity(h.doc(), h.defs()).byPin; return ["a/2", "b/1", "c/1"].map(k => c.get(k));});
    check(new Set(await joins()).size === 1, "control: the three parts share a net");
    await vertex("Y2", String(8 * G));
    after = await state();
    check(near((await item("w")).points.at(-1)[1], 8) && after.steps === 1, after.steps + " undo steps, w is " + JSON.stringify((await item("w")).points));
    check(new Set(await joins()).size === 1, "the parts are on " + await joins());

    what = "a nudge past a wire";
    await open([part("a", 10, 11), part("t", 22, 13), wire("x", [12, 12], [12, 13], [20, 13])], ["a"]);
    await nudge(0, 1);
    after = await state();
    check(near((await item("a")).y, 14), "stops at " + (await item("a")).y / G);
    check(/^Moved on 2 grid points to the next free place/.test(after.status), "says " + after.status);

    what = "a nudge past a wire that draws a lead";
    await open([part("a", 10, 11), part("b", 10, 30), part("c", 14, 11), part("t", 0, 12), wire("x", [2, 12], [8, 12])], ["a", "b"]);
    await nudge(0, 1);
    after = await state();
    check(after.steps === 1 && /^Moved on 1 grid point to the next free place/.test(after.status), after.steps + " steps, says " + after.status);

    what = "a nudge onto a wire in line";
    await open([part("a", 10, 10), part("s", 2, 11), part("t", 22, 11), wire("x", [4, 11], [20, 11])], ["a"]);
    await nudge(0, 1);
    const nets = await page.evaluate(() => {const h = WaffleNavHost, c = Waffle.connectivity(h.doc(), h.defs()).byPin; return ["s/2", "a/1", "a/2", "t/1"].map(k => c.get(k));});
    check(near((await item("a")).y, 11) && nets[0] === nets[1] && nets[2] === nets[3] && nets[1] !== nets[2], "is not inserted: " + nets);
    await act("undo"); check((await state()).steps === 0 && (await item("x")).points.length === 2, "undo does not restore the wire");

    // Six nudges each way over a ring of four wires, each between two parts: along the way, across it, loose and wired.
    const pins = () => page.evaluate(() => {
      const h = WaffleNavHost, groups = {};
      for (const [pin, net] of Waffle.connectivity(h.doc(), h.defs()).byPin) (groups[net] ??= []).push(pin);
      return Object.values(groups).map(g => g.sort().join(" ")).sort();
    });
    const RING = [["n", [8, 16], [32, 16], 0], ["s", [8, 24], [32, 24], 0], ["w", [16, 8], [16, 32], 90], ["e", [24, 8], [24, 32], 90]].flatMap(([id, from, to, angle]) => {
      const out = angle ? [0, 2] : [2, 0];
      return [part(id + 1, from[0] - out[0], from[1] - out[1], {angle}), part(id + 2, to[0] + out[0], to[1] + out[1], {angle}), wire("ring " + id, from, to)];
    });
    let inserted = 0;
    for (const angle of [0, 90]) for (const wired of [[], [0], [1], [0, 1]]) for (const [dx, dy] of [[0, -1], [0, 1], [-1, 0], [1, 0]]) {
      what = (wired.length ? "pins " + wired.map(n => n + 1) + " wired" : "a loose part") + ", turned " + angle + ", nudged " + [dx, dy];
      const ends = angle ? [[20, 18], [20, 22]] : [[18, 20], [22, 20]], far = [[40, 1], [40, 39]];
      await open([part("a", 20, 20, {angle}), ...RING, ...wired.flatMap(n => [part("t" + n, far[n][0] + 2, far[n][1]), wire("lead" + n, ends[n], [ends[n][0], far[n][1]], far[n])])], ["a"]);
      const before = await pins(), rest = list => list.map(g => g.split(" ").filter(pin => !pin.startsWith("a/")).join(" ")).filter(Boolean).sort();
      let was = before;
      for (let n = 1; n <= 6; n++) {
        await page.evaluate(() => WaffleNavHost.info("--"));
        await nudge(dx, dy);
        const now = await pins(), {status} = await state();
        if (!wired.length && status === "A inserted into the wire.") {
          inserted++;
          const held = now.filter(g => g.includes("a/"));
          check(held.length === 2 && held.every(g => g.split(" ").length === 2) && rest(was).length === rest(now).length - 1, "step " + n + " is inserted as " + now.join(", "));
        } else check(String(now) === String(was), "step " + n + " (" + status + ") turns " + was.join(", ") + " into " + now.join(", "));
        was = now;
      }
      const {steps} = await state();
      for (let n = 0; n < steps; n++) await act("undo");
      check(String(await pins()) === String(before), "undo does not restore the nets");
    }
    what = "nudges over the ring"; check(inserted === 4, inserted + " insertions");

    // A pin on another part's pin, and a pin within a wire, are connected too.
    for (const [on, items, end] of [["a pin", [part("b", 6, 6)], 11], ["a wire", [wire("v", [12, 2], [12, 14]), part("b", 14, 2)], 11]]) {
      what = "a part with a pin on " + on;
      await open([part("a", 10, 6), part("s", 2, end), part("t", 22, end), wire("x", [4, end], [20, end]), ...items], ["a"]);
      const before = await pins();
      for (let n = 0; n < 6; n++) {await nudge(0, 1); check(String(await pins()) === String(before), "step " + (n + 1) + " turns " + before.join(", ") + " into " + (await pins()).join(", "));}
    }

    what = "a part dropped in a wire";
    await open([part("a", 10, 6), part("s", 2, 11), part("t", 22, 11), wire("x", [4, 11], [20, 11])], ["a"]);
    await drag(at(10, 6), at(10, 11));
    check((await state()).status === "A inserted into the wire.", "says " + (await state()).status);

    // A command during a held move puts the objects back first, and the pointer then no longer moves them.
    const HOLDS = {
      "a drag":[async () => {await move(at(10, 10)); await page.mouse.down(); await move(at(12, 13));}, () => page.mouse.up()],
      "Move object":[async () => {await act("move-object"); await move(at(10, 10)); await page.mouse.down(); await page.mouse.up(); await move(at(12, 13));}, async () => {await page.mouse.down(); await page.mouse.up();}],
    };
    for (const [name, run] of Object.entries({nudge:() => nudge(0, 1), "align-top":() => act("align-top"), "swap-components":() => act("swap-components")})) {
      const ids = name === "nudge" ? ["a"] : ["a", "b"], items = () => [part("a", 10, 10), part("b", 24, 14, {angle:90}), part("c", 10, 20), wire("w", [8, 10], [8, 20])];
      const loaded = () => page.waitForFunction(() => globalThis.WaffleSwap && globalThis.WaffleGuides);
      await page.evaluate(() => WaffleLazy.need("WaffleSwap", "WaffleGuides")); await loaded();
      await open(items(), ids); await run(); await page.waitForTimeout(80);
      const want = await state();
      what = name + " at rest"; check(want.steps === 1, want.steps + " steps, says " + want.status);
      for (const [how, [hold, release]] of Object.entries(HOLDS)) {
        if (how === "Move object" && name !== "nudge") continue;
        what = name + " during " + how;
        await open(items(), ids); await hold(); await run(); await page.waitForTimeout(80);
        await move(at(16, 18)); await release(); await page.waitForTimeout(60);
        const got = await state();
        check(got.items === want.items && got.steps === 1, got.steps + " steps, says " + got.status + ": " + got.items);
      }
    }

    what = "a nudge with no way on";
    await open([part("a", 10, 10), ...Array.from({length:12}, (_, n) => [part("t" + n, 32, 11 + n), wire("x" + n, [11, 11 + n], [30, 11 + n])]).flat()], ["a"]);
    await nudge(0, 1);
    after = await state();
    check(after.steps === 0 && /^Not moved: .*would be joined\. Edit › Move without wires leaves the wires behind\.$/.test(after.status), after.steps + " steps, says " + after.status);

    what = "a drop that routes its wires afresh";
    await open([part("a", 10, 11), part("b", 20, 11), wire("w", [12, 11], [18, 11]), part("c", 20, 13), part("d", 10, 13), wire("v", [12, 13], [18, 13])], ["a"]);
    await drag(at(10, 11), at(13, 14));
    after = await state();
    check(after.status === "Wires rerouted to keep the nets.", "says " + after.status);
    // Drag takes the wires along as the mouse does; the commands that move leave them where they are.
    const held = async command => {
      await act(command); await page.waitForFunction(command => command === "move-object" || WaffleNavHost.tool() === "pick-point", command);
      await move(at(10, 11)); await page.mouse.down(); await page.mouse.up(); await page.waitForFunction(() => WaffleNavHost.drag()?.sticky);
      const said = (await state()).status; await move(at(13, 14)); await page.mouse.down(); await page.mouse.up(); await page.waitForTimeout(60);
      return said;
    };
    await act("undo"); await held("drag-object");
    after = await state();
    check(after.steps === 1 && after.status === "Wires rerouted to keep the nets.", "Drag says " + after.status);
    for (const command of ["move-object", "move-selection", "sch-move-detach"]) {
      what = command;
      await open([part("a", 10, 11), part("b", 20, 11), wire("w", [12, 11], [18, 11])], ["a"]);
      const before = JSON.parse((await state()).items), said = await held(command);
      after = await state(); const [moved, ...rest] = JSON.parse(after.items);
      check(moved.x === 13 * 2.54 && moved.y === 14 * 2.54, "a is at " + [moved.x, moved.y]);
      check(JSON.stringify(rest) === JSON.stringify(before.slice(1)), "the wire followed: " + after.items);
      check(after.steps === 1 && /^Move without wires/.test(said), after.steps + " steps, said " + said);
      await act("undo"); check((await state()).items === JSON.stringify(before), "undo does not restore the sheet");
    }
    assert.deepEqual(errors, []);
    assert.deepEqual(failures, [], failures.length + " of " + checks + " checks failed");
    console.log("PASS schematic edits are one change each: " + Object.keys(EDITS).join(", ") + "; " + checks + " checks");
  } finally {await page.close();}
};
if (require.main === module) (async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch({channel:"chrome"});
  try {await module.exports(browser);} finally {await browser.close();}
})().catch(error => {console.error(error.message); process.exitCode = 1;});
