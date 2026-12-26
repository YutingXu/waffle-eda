"use strict";
// The keys of the KiCad-like set and Altium's own keys, pressed for real: on a sheet, on a board, while routing, while
// tuning, with an object in hand and in 3D. Each press runs its command once, and what it does is there to see. In
// KiCad-like each command of Waffle Classic that has no key in a document has a menu or toolbar entry that works there.
// Run: node tests/editor/browser-set-keys.cjs (NODE_PATH for Playwright Core).
const assert = require("node:assert/strict"), path = require("node:path");
const {pathToFileURL} = require("node:url");
const G = 2.54;
const DEF = {id: "r", name: "R", category: "R", prefix: "R", value: "1k", symbol: {pins: [{number: "1", name: "1", x: -2 * G, y: 0}, {number: "2", name: "2", x: 2 * G, y: 0}],
  shapes: [{kind: "path", points: [[-G, -1], [G, -1], [G, 1], [-G, 1]], closed: true}]},
  footprint: {pads: [{number: "1", x: -1, y: 0, w: .8, h: 1, shape: "rect", layer: "Top"}, {number: "2", x: 1.5, y: 0, w: .8, h: 1, shape: "rect", layer: "Top"}], shapes: []}};
// "rotate" is Classic's own name for Rotate clockwise, which has a key and the entry.
const NO_ENTRY = ["rotate"];

(async () => {
  const browser = await require("../support/playwright.cjs").chromium.launch(process.env.CHROME ? {executablePath: process.env.CHROME} : {channel: "chrome"});
  try {
    const page = await browser.newPage({viewport: {width: 1440, height: 900}, reducedMotion: "reduce"}), errors = [];
    page.on("pageerror", e => errors.push(e.message));
    await page.addInitScript(() => localStorage.setItem("atrium.prefs", JSON.stringify({format: "atrium-prefs", version: 1, values: {"general.startPage": "never"}})));
    await page.goto(pathToFileURL(path.join(__dirname, "../../app/index.html")).href);
    await page.waitForFunction(() => globalThis.WaffleNavHost?.project?.());
    await page.evaluate(async () => {
      await WaffleLazy.need(["WaffleSchPlace", "WafflePastePlan", "WafflePCBEdit", "WafflePCBDraw", "WaffleWireEdit", "WaffleRouter", "WaffleLength", "WaffleLengthUI", "WaffleKeymapPresets"]);
      const run = WaffleKeymap.invoke; globalThis.ran = []; WaffleKeymap.invoke = (binding, ...rest) => { ran.push(binding.id); return run(binding, ...rest); };
    });
    const wait = (ms = 60) => page.waitForTimeout(ms);
    const see = () => page.evaluate(() => { const h = WaffleNavHost; return {ran: ran.splice(0), tool: h.tool(), selection: h.selection(), items: JSON.parse(JSON.stringify(h.doc().items)), scale: h.view().scale(), camera: h.view().camera(), layer: h.activeLayer(),
      status: document.querySelector("#status").textContent, dialog: (d => d ? (d.getAttribute("aria-label") || "") + " " + (d.querySelector("h1,h2,h3")?.textContent || "") : "")(document.querySelector("dialog[open]")), field: !!document.activeElement.closest("#inspector")}; });
    const to = async ([x, y], steps = 1) => { const [px, py] = await page.evaluate(p => { const r = WaffleNavHost.canvas().getBoundingClientRect(), s = WaffleNavHost.view().worldToScreen(p); return [r.left + s[0], r.top + s[1]]; }, [x, y]); await page.mouse.move(px, py, {steps}); await wait(); return [px, py]; };
    const click = async at => { const [x, y] = await to(at); await page.mouse.click(x, y); await wait(); };
    const PCB = [20, 10], SHEET = [16 * G, 16 * G], on = kind => kind === "pcb" ? PCB : [15 * G, 16 * G]; // the left edge of the symbol
    // Three parts, the third locked on the board, and a track on net A or a wire; `select` chosen and the pointer on the first part.
    // The project of the press before is used again while it is as it was opened.
    const open = async (kind, set, select = ["a"]) => {
      await page.evaluate(async ({kind, set, def, G, PCB, SHEET}) => {
        const h = WaffleNavHost, board = kind === "pcb", [x, y] = board ? PCB : SHEET, now = () => JSON.stringify([h.doc().kind, h.doc().items, h.activeLayer(), h.in3D()]), show = () => h.zoomTo(board ? [0, 0, 60, 40] : [0, 0, 48 * G, 32 * G], {margin: .02});
        WaffleKeymap.setPreset(set); if (h.doc().kind === kind && globalThis.opened === now()) return show();
        const p = Waffle.project("Keys", [def]), doc = p.documents.find(d => d.kind === kind); doc.grid = board ? 1 : G;
        doc.items = [["a", x, y], ["b", x + 8 * G, y], ["c", x + 10 * G, y + 4 * G]].map(([id, x, y], i) => ({id, kind: "part", def: "r", ref: "R" + (i + 1), value: "1k", link: id, x, y, pinNets: {}, ...(board && {layer: "Top", angle: 0, ...(id === "c" && {locked: true})})}));
        if (board) { doc.outline = [[0, 0], [60, 0], [60, 40], [0, 40]]; doc.items.push({id: "t", kind: "track", net: "A", layer: "Top", width: .25, points: [[5, 30], [55, 30]]}); }
        else doc.items.push({id: "t", kind: "wire", points: [[4 * G, 26 * G], [20 * G, 26 * G]]});
        await h.openProject(p); await h.selectDocument(doc.id); show(); globalThis.opened = now();
      }, {kind, set, def: DEF, G, PCB, SHEET});
      for (let held = 0; held < 3;) { await page.evaluate(ids => WaffleNavHost.select(ids, ids[0]), select); await wait(30); held = await page.evaluate(() => WaffleNavHost.selection().length) === select.length ? held + 1 : 0; }
      await page.evaluate(() => WaffleNavHost.canvas().focus()); await to(on(kind)); await see();
    };
    // Presses the key once, looks, and leaves whatever it started.
    let pressed = 0;
    const press = async (key, id, where, check = () => true, ms = 120) => {
      const before = await see(); await page.keyboard.press(key); await wait(ms); const after = await see(), what = key + ", " + where;
      assert.deepEqual(after.ran, id ? [id] : [], what); assert.ok(check(after, before), what + ": " + JSON.stringify({...after, items: after.items.slice(0, 1)})); pressed++; return after;
    };
    const leave = async () => { for (let i = 0; i < 4 && (i < 2 || await page.evaluate(() => WaffleNavHost.tool() !== "select" || !!document.querySelector("dialog[open]"))); i++) { await page.keyboard.press("Escape"); await wait(40); } };
    const each = async (kind, set, rows) => { for (const [key, id, check, ms, select] of rows) { await open(kind, set, select); await press(key, id, set + ", " + kind, check, ms); await leave(); } };
    const tool = name => s => s.tool === name, says = text => s => text.test(s.status), dialog = text => s => text.test(s.dialog), first = f => (s, b) => f(s.items[0], b.items[0]);
    const both = () => [["r", "rotate-ccw", first((n, o) => (n.angle || 0) !== (o.angle || 0))], ["Shift+R", "rotate-cw", first((n, o) => (n.angle || 0) !== (o.angle || 0))], ["e", "board-properties", s => s.field && /Properties: R1/.test(s.status), 250],
      ["Control+d", "duplicate", tool("paste")], ["Control+Shift+V", "paste-special"], ["Control+Shift+A", "deselect", s => !s.selection.length], ["F1", "zoom-in-pointer", (s, b) => s.scale > b.scale], ["F2", "zoom-out-pointer", (s, b) => s.scale < b.scale],
      ["Control+-", "zoom-out", (s, b) => s.scale < b.scale], ["Shift+ArrowLeft", "camera-pan-left", (s, b) => s.camera.cx !== b.camera.cx && s.items[0].x === b.items[0].x], ["Control+ArrowUp", "nudge-up", first((n, o) => n.y !== o.y)], ["Control+ArrowUp", "cursor-up-10", first((n, o) => n.y === o.y), 60, []],
      ["Control+Shift+F3", "drc-next", s => s.status !== "Ready"], ["~", "query-clear", says(/clear/)], ["m", "move-object", tool("move-object")], ["g", "drag-object", tool("pick-point")], ["F8", "eco", () => true, 300]];

    await each("schematic", "kicad", [...both(), ["p", "sch-power", tool("sch-place")], ["t", "sch-text", dialog(/text/i), 250], ["s", "sch-sheet-symbol", dialog(/sheet symbol/i), 250], ["b", "sch-bus", says(/bus/)], ["z", "sch-bus-entry", says(/bus entry/)],
      ["q", "sch-noerc", says(/No ERC/)], ["h", "sch-port", says(/PORT1/)], ["i", "sch-line", says(/line/)], ["x", "mirror-x", first(n => n.mirror)], ["y", "mirror-y", first(n => n.mirror)], ["u", "rename-object", says(/new name/), 250], ["f", "swap-variant-pick", says(/footprint/), 250],
      ["Control+l", "sch-offsheet", says(/NET1/)], ["Alt+ArrowUp", "sch-hierarchy-up", says(/top of the hierarchy/)], ["Alt+Backspace", "sch-hierarchy-up", says(/top of the hierarchy/)], ["Control+e", "library:symbol-editor", dialog(/Symbol editor/), 800],
      ["w", "route", tool("route")], ["l", "label", tool("label")], ["j", "junction", tool("junction")], ["e", "board-properties", s => s.selection[0] === "a" && s.field, 250, []]]);
    await each("pcb", "kicad", [...both(), ["l", "lock", first(n => n.locked)], ["l", "unlock", s => !s.items[2].locked, 120, ["c"]], ["l", "lock", s => s.items[0].locked && s.items[2].locked, 120, ["a", "c"]], ["l", "lock", says(/Select an object first/), 120, []],
      ["`", "highlight-net", says(/Highlighting net A/), 120, ["t"]], ["u", "select-connection", says(/selected in the connection/), 200, ["t"]], ["b", "repour", says(/polygon pours/), 250], ["6", "route-diffpair", tool("route-diffpair")], ["7", "length-tune", tool("length-tune")],
      ["8", "length-tune-pair", tool("length-tune-pair")], ["9", "length-tune-skew", tool("length-tune-skew")], ["x", "route", tool("route")], ["Control+f", "find", dialog(/Quick search/), 250], ["Control+Shift+X", "via", tool("via")], ["Control+Shift+L", "pcb-line", says(/Place line/)],
      ["Control+Shift+H", "pcb-dim-linear", says(/linear dimension/)], ["Control+Shift+K", "pcb-keepout-region", says(/keepout region/)], ["Alt+z", "polygon-pour", says(/Place polygon pour\./)], ["Shift+C", "pcb-pour-cutout", says(/pour cutout/)], ["+", "layer-next", (s, b) => s.layer !== b.layer],
      ["-", "layer-prev", (s, b) => s.layer !== b.layer], ["h", "layer-mode", says(/layers/)], ["f", "flip-side", first(n => n.layer === "Bottom")], ["Control+e", "library:footprint-editor", dialog(/Footprint editor/), 800], ["e", "board-properties", s => s.selection[0] === "a" && s.field, 250, []]]);
    // Several objects stay selected when their properties open; a double-click edits the one under the pointer.
    await open("pcb", "kicad", ["a", "b"]); await press("e", "board-properties", "two parts", s => s.selection.length === 2 && /2 objects/.test(s.status), 250);
    await open("pcb", "altium", ["b"]); await page.mouse.dblclick(...await to(PCB)); await wait(250); assert.deepEqual(await see().then(s => [s.selection, s.field]), [["a"], true], "a double-click");

    // While routing: the first corner is set and the track follows the pointer.
    const route = async (set, key, id, check) => { await open("pcb", set, []); await page.evaluate(() => WaffleNavHost.act("route")); await wait(); await click([10, 20]); await to([20, 24], 4); await see(); await press(key, id, set + ", routing", check, 200); await leave(); };
    const routing = tool("route");
    for (const row of [["v", "route-via", routing], ["w", "route-width", says(/width/)], ["Shift+W", "route-width-prev", says(/width/)], ["q", "route-width-pick", routing], ["'", "route-via-size", says(/^Via/)], ["\\", "route-via-size-prev", says(/^Via/)], ["/", "route-bend", routing],
      ["Control+/", "route-mode", (s, b) => s.status !== b.status], ["Shift+R", "route-conflict", (s, b) => s.status !== b.status], ["e", "tool-properties", routing], ["+", "layer-next", s => routing(s) && s.layer === "Bottom"], ["End", "escape-done", tool("select")],
      ["r", "", routing], ["l", "", routing], ["u", "", routing], ["b", "", routing], ["6", "", routing]]) await route("kicad", ...row);
    await route("altium", "Shift+F", "route-follow", (s, b) => s.status !== b.status);
    // A wire goes on when a letter of KiCad's tools is pressed.
    for (const [key, id, check] of [["/", "route-bend", routing], ["Control+/", "route-mode", routing], ["l", "", routing], ["p", "", routing], ["t", "", routing], ["End", "escape-done", tool("select")]]) {
      await open("schematic", "kicad", []); await page.keyboard.press("w"); await wait(); await click([4 * G, 4 * G]); await to([10 * G, 8 * G], 4); await see(); await press(key, id, "drawing a wire", check); await leave();
    }

    // While tuning: the prompt names the keys of the set, and each key changes the value it names in the properties.
    const values = async () => { await page.keyboard.press("Tab"); await page.waitForSelector("dialog[open]"); const v = await page.evaluate(() => Object.fromEntries([...document.querySelectorAll("dialog[open] label")].map(l => [l.textContent.trim(), (l.control || l.querySelector("input"))?.value]))); await page.keyboard.press("Escape"); await wait(); return v; };
    const PROMPT = {kicad: "4/3: amplitude. 2/1: gap. ,/.: mitre. [/]: rounding.", altium: ",/.: amplitude. 3/4: gap. 1/2: mitre. [/]: rounding.", classic: "1/2: amplitude. 3/4: gap. ,/.: mitre. [/]: rounding."};
    const KEYS = {kicad: {3: "amplitude-up", 4: "amplitude-down", 1: "gap-up", 2: "gap-down", ",": "miter-down", ".": "miter-up"}, altium: {",": "amplitude-down", ".": "amplitude-up", 3: "gap-down", 4: "gap-up", 1: "miter-down", 2: "miter-up"}, classic: {1: "amplitude-down", 2: "amplitude-up", 3: "gap-down", 4: "gap-up", ",": "miter-down", ".": "miter-up"}};
    for (const [set, keys] of Object.entries(KEYS)) {
      await open("pcb", set, []); await page.evaluate(() => WaffleNavHost.act("length-tune")); await wait(150);
      const {status} = await see(); assert.ok(status.startsWith("Click a track to tune its length. " + PROMPT[set]) && status.endsWith(" properties."), set + ": " + status);
      await click([10, 30]); await to([35, 30], 5); await wait(100);
      for (const key of Object.keys(keys)) await page.keyboard.press(key); // the gap has no value before its first change
      for (const [key, id] of Object.entries(keys)) {
        const word = {amplitude: /amplitude/i, gap: /gap|pitch/i, miter: /mit(re|er)/i}[id.split("-")[0]], pick = v => Object.entries(v).filter(([name]) => word.test(name)).map(x => parseFloat(x[1]));
        const before = pick(await values()); await see(); await press(key, "length-" + id, set + ", tuning"); const after = pick(await values());
        assert.ok(before.length && after.some((v, i) => /up/.test(id) ? v > before[i] : v < before[i]), [set, key, id, before, after].join(" "));
      }
      await leave();
    }
    await open("pcb", "altium", []); await page.evaluate(() => WaffleNavHost.act("length-tune-phase")); await wait(150); assert.match((await see()).status, / ,\/\.: distance\. 3\/4: tolerance\. \[\/\]: rounding\. .+ properties\.$/); await leave();
    await open("pcb", "kicad", []); await page.keyboard.press("7"); await wait(100); await click([10, 30]); await to([35, 30], 5); await see(); await press("Control+l", "length-properties", "tuning", dialog(/tuning/i), 250); await leave();

    // With an object in hand.
    const hold = async (kind, key, id, check) => { await open(kind, "kicad"); await page.keyboard.press("m"); await wait(); const at = on(kind); await click(at); await to(at.map(v => v + 4), 4); await see(); const s = await press(key, id, "a held part on a " + kind, check); await leave(); return s; };
    const held = tool("move-object"), properties = s => s.field && /Properties of R1/.test(s.status);
    for (const row of [["r", "rotate-ccw", held], ["Shift+R", "rotate-cw", held], ["l", "flip-side", says(/flipped to the bottom/)], ["f", "flip-side", says(/flipped to the bottom/)], ["e", "move-properties", properties], ["u", "", held], ["b", "", held], ["+", "layer-next", held], ["End", "escape-done", tool("select")]]) await hold("pcb", ...row);
    for (const row of [["r", "rotate-ccw", held], ["x", "mirror-x", held], ["e", "move-properties", properties], ["l", "", held], ["p", "", held], ["End", "escape-done", tool("select")]]) await hold("schematic", ...row);

    // The arrows with Ctrl take what is held ten grid steps on, and one selected part one step.
    for (const kind of ["schematic", "pcb"]) for (const [arrow, id, axis, sign] of [["Right", "cursor-right-10", 0, 1], ["Up", "cursor-up-10", 1, -1]]) {
      const at = async () => page.evaluate(axis => { const h = WaffleNavHost, i = h.doc().items[0]; return [h.drag()?.kind, axis ? i.y : i.x, h.doc().grid]; }, axis);
      await open(kind, "kicad"); await page.evaluate(() => WaffleNavHost.act("move-selection")); await wait(); const start = on(kind); await click(start); await to(start.map(v => v + 4), 4); await see();
      const [, from, grid] = await at(); await press("Control+Arrow" + arrow, id, "a held part on a " + kind, () => true, 200); const [drag, now] = await at();
      assert.equal(drag, "move", kind); assert.ok(Math.abs(now - from - sign * 10 * grid) < 1e-6, [kind, arrow, from, now, grid].join(" ")); await leave();
    }
    // A single letter does not end a drag of a segment that the mouse button still holds.
    for (const [kind, keys, at] of [["schematic", "bipqzsthuf", [12 * G, 26 * G]], ["pcb", "ub", [30, 30]]]) for (const key of keys) {
      await open(kind, "kicad", []); await to(at); await page.mouse.down(); await to([at[0], at[1] + 3 * (kind === "pcb" ? 1 : G)], 4); await see();
      const holds = () => page.evaluate(() => !!WaffleNavHost.drag()); assert.ok(await holds(), "a segment is dragged on a " + kind);
      await press(key, "", "a segment dragged on a " + kind, s => s.tool === "select" && !s.dialog); assert.ok(await holds(), key + " leaves the drag on a " + kind);
      await page.mouse.up(); await wait(); assert.ok((await see()).items.find(i => i.id === "t").points.some(p => p[1] !== at[1]), key + ": the segment moved on a " + kind); await leave();
    }

    // In 3D. A tool of the 2D view says how to go back.
    await open("pcb", "kicad"); await press("Alt+3", "view-3d", "a board", () => true, 500); await page.waitForFunction(() => WaffleNavHost.in3D()); await wait(300);
    const two = says(/Press 2 to return/);
    for (const [key, id, check = () => true] of [["z", "view3d-top"], ["Shift+Z", "view3d-bottom"], ["9", "view3d-bottom"], ["+", "zoom-in"], ["-", "zoom-out"], ["l", "flip-side", first(n => n.layer === "Bottom")], ["f", "view3d-flip"], ["7", "length-tune", two], ["x", "route", two], ["h", "layer-mode", two], ["e", "board-properties", s => s.field && /R1/.test(s.status)]]) await press(key, id, "3D", check, 300);
    await page.evaluate(() => WaffleNavHost.act("view-2d")); await wait(200);

    // Altium's other new keys.
    await each("pcb", "altium", [["Shift+F12", "pcb-list", () => true, 400], ["Control+q", "selection-memory", () => true, 300], ["Control+e", "snap-options", () => true, 300], ["Control+Shift+G", "grid-custom", () => true, 300], ["Control+Alt+g", "route-gloss", s => s.status !== "Ready", 300, ["t"]]]);

    // KiCad-like against the set it is based on: what has no key in a document has an entry there that can be clicked.
    let entries = 0;
    for (const kind of ["schematic", "pcb"]) {
      await open(kind, "kicad", ["a", "b"]);
      const lost = await page.evaluate(kind => {
        const K = WaffleKeymap, works = set => { K.setPreset(set); return new Set([...K.table().byCommand].filter(([id, rows]) => !K.command(id).focus && rows.some(r => K.contexts().some(s => s.kind === kind && r.test(s, s.canvas) && K.resolve(r.key, s) === id))).map(x => x[0])); };
        const base = works("classic"), own = works("kicad"); return [...base].filter(id => !own.has(id));
      }, kind);
      assert.ok(lost.length > 8); const none = [];
      for (const id of lost) {
        await page.evaluate(() => WaffleNavHost.select(["a", "b"], "a")); await wait(30); const before = await see();
        const found = await page.evaluate(({id, kind}) => {
          const {action} = WaffleKeymap.command(id), entry = [...document.querySelectorAll(".work-menu [data-action], #tools [data-action]")].find(n => n.dataset.action === action && (!n.dataset.scope || n.dataset.scope === kind) && !n.disabled && n.getAttribute("aria-disabled") !== "true");
          entry?.click(); return !!entry;
        }, {id, kind});
        if (!found) { none.push(id); continue; }
        await wait(150); const after = await see(); assert.doesNotMatch(after.status, /Open a |is for |not available|unavailable/, id + " from the menu on a " + kind); if (id !== "drc") assert.equal(after.items.length, before.items.length); entries++; await leave(); if (id === "drc") await open(kind, "kicad", ["a", "b"]);
      }
      assert.deepEqual(none, NO_ENTRY, "commands with neither a key nor an entry on a " + kind);
    }
    // Design rule check is for the board, and is offered on a sheet too, where it opens the board and checks that.
    for (const way of ["menu", "Quick Search"]) {
      await open("schematic", "kicad", []);
      if (way === "menu") { await page.locator('.work-menu[data-menu="tools"] > summary').click(); await page.locator('.work-menu[data-menu="tools"] [data-action="drc"]').click(); }
      else { await page.evaluate(() => WaffleNavHost.act("command-palette")); await wait(300); await page.keyboard.type("design rule check"); await page.locator("dialog[open] [role=option]").filter({hasText: "Design rule check"}).first().click(); }
      await page.waitForFunction(() => WaffleNavHost.doc().kind === "pcb").catch(() => assert.fail(way + ": Design rule check did not open the board")); await page.waitForFunction(() => /rule|violation/i.test(document.getElementById("status").textContent)); await leave();
    }
    assert.deepEqual(errors, []);
    console.log("PASS " + pressed + " presses in the KiCad-like, Altium-style and Classic sets on a sheet, a board, while routing and tuning, with an object in hand and in 3D, and " + entries + " menu entries for the commands without a key.");
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
